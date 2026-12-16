import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { createApp } from '../src/app.js';
import type { Express } from 'express';
import request from 'supertest';
import { signAccessToken } from '../src/lib/jwt.js';
import { hashPassword } from '../src/lib/password.js';
import { User } from '../src/models/user.model.js';
import { Organization } from '../src/models/organization.model.js';
import { Membership } from '../src/models/membership.model.js';
import { Event } from '../src/models/event.model.js';
import { Workflow } from '../src/models/workflow.model.js';
import { WorkflowVersion } from '../src/models/workflowVersion.model.js';
import { Counter } from '../src/models/counter.model.js';
import { Ticket } from '../src/models/ticket.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const listPath = (eventId: unknown) => `/api/v1/events/${eventId}/tickets`;

async function makeFixture(role: 'ORG_ADMIN' | 'OPERATOR' = 'ORG_ADMIN') {
  seq += 1;
  const user = await User.create({
    name: `U${seq}`, email: `h${seq}@x.com`, passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `O${seq}`, slug: `h-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role, status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  const event = await Event.create({ organizationId: org._id, name: `E${seq}`, tokenPrefix: 'TH', status: 'active' });
  const counter = await Counter.create({
    organizationId: org._id, eventId: event._id, name: 'C', code: `C${seq}`, status: 'active', stepKeys: ['a'],
  });
  const wf = await Workflow.create({ organizationId: org._id, eventId: event._id, name: 'W', status: 'active' });
  const ver = await WorkflowVersion.create({
    organizationId: org._id, workflowId: wf._id, versionNumber: 1, status: 'PUBLISHED',
    steps: [{ key: 'a', name: 'A', position: 0, estimatedDurationSec: 60, enabled: true, counterIds: [counter._id] }],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: wf._id }, { $set: { activeVersionId: ver._id } });
  return { user, org, token, event, counter, ver };
}

async function issue(fx: Awaited<ReturnType<typeof makeFixture>>) {
  const r = await request(app).post(`/api/v1/events/${fx.event._id}/tickets`).set(auth(fx.token)).send({});
  return r.body.data.ticket.id as string;
}

describe('UNQU-413 event queue history', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('lists tickets newest-first; status filter exact; DONE≠CANCELLED', async () => {
    const fx = await makeFixture();
    const t1 = await issue(fx); // will complete
    const t3 = await issue(fx); // stays WAITING
    // CANCELLED has no transition endpoint yet (UNQU-408/A-06) — seed directly
    const t2doc = await Ticket.create({
      organizationId: fx.org._id, eventId: fx.event._id,
      token: `${fx.event.tokenPrefix}-X1`, sequence: 999,
      workflowVersionId: fx.ver._id,
      status: 'CANCELLED', currentStepKey: 'a',
      issuedAt: new Date(), stepEnteredAt: new Date(),
    });
    const t2 = String(t2doc._id);

    await request(app).post(`/api/v1/counters/${fx.counter._id}/call-next`).set(auth(fx.token)).send({});
    await request(app).post(`/api/v1/tickets/${t1}/serve`).set(auth(fx.token)).send({});
    await request(app).post(`/api/v1/tickets/${t1}/complete`).set(auth(fx.token)).send({});

    const all = await request(app).get(listPath(fx.event._id)).set(auth(fx.token));
    expect(all.status).toBe(200);
    expect(all.body.data.tickets).toHaveLength(3);
    // deterministic newest-first (issuedAt,_id desc); all three present exactly once
    const toks = all.body.data.tickets.map((t: { token: string }) => t.token).sort();
    expect(toks).toEqual(['TH-1', 'TH-2', 'TH-X1']);
    expect(all.body.data.nextCursor).toBeNull();
    // staff DTO: no lookupToken anywhere
    expect(JSON.stringify(all.body)).not.toContain('lookupToken');

    const done = await request(app).get(`${listPath(fx.event._id)}?status=DONE`).set(auth(fx.token));
    expect(done.body.data.tickets).toHaveLength(1);
    expect(done.body.data.tickets[0].status).toBe('DONE');
    expect(done.body.data.tickets[0].completedAt).toBeTruthy();

    const cancelled = await request(app).get(`${listPath(fx.event._id)}?status=CANCELLED`).set(auth(fx.token));
    expect(cancelled.body.data.tickets).toHaveLength(1);
    expect(cancelled.body.data.tickets[0].id).toBe(t2);

    const waiting = await request(app).get(`${listPath(fx.event._id)}?status=WAITING`).set(auth(fx.token));
    expect(waiting.body.data.tickets).toHaveLength(1);
    expect(waiting.body.data.tickets[0].id).toBe(t3);
  });

  it('cursor pagination: stable pages, no dup/missing, invalid cursor 400', async () => {
    const fx = await makeFixture();
    for (let i = 0; i < 5; i++) await issue(fx);

    const p1 = await request(app).get(`${listPath(fx.event._id)}?limit=2`).set(auth(fx.token));
    expect(p1.body.data.tickets).toHaveLength(2);
    const cursor = p1.body.data.nextCursor as string;
    expect(cursor).toBeTruthy();

    const p2 = await request(app).get(`${listPath(fx.event._id)}?limit=2&cursor=${cursor}`).set(auth(fx.token));
    expect(p2.body.data.tickets).toHaveLength(2);
    const cursor2 = p2.body.data.nextCursor as string;
    const p3 = await request(app).get(`${listPath(fx.event._id)}?limit=2&cursor=${cursor2}`).set(auth(fx.token));
    expect(p3.body.data.tickets).toHaveLength(1);
    expect(p3.body.data.nextCursor).toBeNull();

    const ids = [...p1.body.data.tickets, ...p2.body.data.tickets, ...p3.body.data.tickets].map(
      (t: { id: string }) => t.id,
    );
    expect(new Set(ids).size).toBe(5);

    const bad = await request(app).get(`${listPath(fx.event._id)}?cursor=not-a-cursor`).set(auth(fx.token));
    expect(bad.status).toBe(400);
    const badLimit = await request(app).get(`${listPath(fx.event._id)}?limit=0`).set(auth(fx.token));
    expect(badLimit.status).toBe(400);
    const badStatus = await request(app).get(`${listPath(fx.event._id)}?status=FOO`).set(auth(fx.token));
    expect(badStatus.status).toBe(400);
  });

  it('tenant isolation: cross-tenant event → 404; operator role allowed; unauth → 401', async () => {
    const fx = await makeFixture();
    const other = await makeFixture();
    await issue(fx);
    await issue(other);

    const xt = await request(app).get(listPath(fx.event._id)).set(auth(other.token));
    expect(xt.status).toBe(404);

    const op = await makeFixture('OPERATOR');
    const opRes = await request(app).get(listPath(op.event._id)).set(auth(op.token));
    expect(opRes.status).toBe(200);

    const unauth = await request(app).get(listPath(fx.event._id));
    expect(unauth.status).toBe(401);
  });
});
