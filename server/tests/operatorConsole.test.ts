import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { Types } from 'mongoose';
import { createApp } from '../src/app.js';
import { signAccessToken } from '../src/lib/jwt.js';
import { hashPassword } from '../src/lib/password.js';
import { User } from '../src/models/user.model.js';
import { Organization } from '../src/models/organization.model.js';
import { Membership } from '../src/models/membership.model.js';
import { Event } from '../src/models/event.model.js';
import { Workflow } from '../src/models/workflow.model.js';
import { WorkflowVersion } from '../src/models/workflowVersion.model.js';
import { Counter } from '../src/models/counter.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeUser() {
  seq += 1;
  return User.create({
    name: `User ${seq}`, email: `oc${seq}@example.com`, passwordHash: hashPassword('password-123'),
  });
}

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

/** Org + admin + one counter-capable event/workflow/counter, all active. */
async function makeFixture() {
  const admin = await makeUser();
  const org = await Organization.create({
    name: `Org ${seq}`, slug: `oc-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: admin._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const adminToken = signAccessToken({ id: String(admin._id), authVersion: admin.authVersion });

  const event = await Event.create({
    organizationId: org._id, name: `E${seq}`, tokenPrefix: 'TKT', status: 'active',
  });
  const workflow = await Workflow.create({
    organizationId: org._id, eventId: event._id, name: `W${seq}`, status: 'active',
  });
  const counter = await Counter.create({
    organizationId: org._id, eventId: event._id, name: 'C1', code: `C${seq}`,
    status: 'active', stepKeys: ['a'],
  });
  const version = await WorkflowVersion.create({
    organizationId: org._id, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
    steps: [{ key: 'a', name: 'A', position: 0, estimatedDurationSec: 60, enabled: true, counterIds: [counter._id] }],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  return { admin, org, adminToken, event, counter };
}

async function inviteOperator(f: Awaited<ReturnType<typeof makeFixture>>, role: 'OPERATOR' | 'ORG_ADMIN' = 'OPERATOR') {
  const op = await makeUser();
  await Membership.create({
    userId: op._id, organizationId: f.org._id, role, status: 'invited',
  });
  const opToken = signAccessToken({ id: String(op._id), authVersion: op.authVersion });
  return { op, opToken };
}

describe('UNQU-711 operator console backend surface', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('GET /auth/me returns user + memberships (active and invited, org names)', async () => {
    const f = await makeFixture();
    const { op, opToken } = await inviteOperator(f);
    const res = await request(app).get('/api/v1/auth/me').set(auth(opToken));
    expect(res.status).toBe(200);
    expect(res.body.data.user.id).toBe(String(op._id));
    const m = res.body.data.memberships.find(
      (x: { organizationId: string }) => x.organizationId === String(f.org._id),
    );
    expect(m).toMatchObject({ role: 'OPERATOR', status: 'invited', organizationName: f.org.name });
    // unauthenticated → 401
    expect((await request(app).get('/api/v1/auth/me')).status).toBe(401);
  });

  it('POST /organizations/:orgId/members/accept activates own invite; wrong user/org → 404', async () => {
    const f = await makeFixture();
    const { op, opToken } = await inviteOperator(f);
    const other = await makeUser();
    const otherToken = signAccessToken({ id: String(other._id), authVersion: other.authVersion });

    // invited member cannot reach tenant-scoped routes yet
    expect(
      (await request(app).get(`/api/v1/organizations/${f.org._id}/my/counters`).set(auth(opToken))).status,
    ).toBe(404);

    // someone else's invite is invisible
    expect(
      (await request(app).post(`/api/v1/organizations/${f.org._id}/members/accept`).set(auth(otherToken))).status,
    ).toBe(404);
    // unknown org → uniform 404
    expect(
      (await request(app).post(`/api/v1/organizations/${new Types.ObjectId()}/members/accept`).set(auth(opToken))).status,
    ).toBe(404);
    expect((await request(app).post(`/api/v1/organizations/${f.org._id}/members/accept`)).status).toBe(401);

    const ok = await request(app).post(`/api/v1/organizations/${f.org._id}/members/accept`).set(auth(opToken));
    expect(ok.status).toBe(200);
    expect(ok.body.data.member.status).toBe('active');

    // idempotent re-accept → still active
    const again = await request(app).post(`/api/v1/organizations/${f.org._id}/members/accept`).set(auth(opToken));
    expect(again.status).toBe(200);

    // now tenant routes work
    expect(
      (await request(app).get(`/api/v1/organizations/${f.org._id}/my/counters`).set(auth(opToken))).status,
    ).toBe(200);
  });

  it('GET /counters/:counterId/current returns the counter-claimed in-flight ticket', async () => {
    const f = await makeFixture();
    const current = (t: string) =>
      request(app).get(`/api/v1/counters/${f.counter._id}/current`).set(auth(t));

    // empty → null
    expect((await current(f.adminToken)).body.data.ticket).toBeNull();

    // issue + call-next → CALLED ticket is "current"
    const issue = await request(app).post(`/api/v1/events/${f.event._id}/tickets`).set(auth(f.adminToken)).send({});
    const ticketId = issue.body.data.ticket.id as string;
    await request(app).post(`/api/v1/counters/${f.counter._id}/call-next`).set(auth(f.adminToken)).send({});
    let res = await current(f.adminToken);
    expect(res.body.data.ticket.id).toBe(ticketId);
    expect(res.body.data.ticket.status).toBe('CALLED');

    // serve → still current (SERVING)
    await request(app).post(`/api/v1/tickets/${ticketId}/serve`).set(auth(f.adminToken)).send({});
    res = await current(f.adminToken);
    expect(res.body.data.ticket.status).toBe('SERVING');

    // complete (single-step workflow) → DONE → no longer current
    await request(app).post(`/api/v1/tickets/${ticketId}/complete`).set(auth(f.adminToken)).send({});
    res = await current(f.adminToken);
    expect(res.body.data.ticket).toBeNull();

    // security: unauth → 401; unknown counter → 404; other tenant → 404
    expect((await request(app).get(`/api/v1/counters/${f.counter._id}/current`)).status).toBe(401);
    expect(
      (await request(app).get(`/api/v1/counters/${new Types.ObjectId()}/current`).set(auth(f.adminToken))).status,
    ).toBe(404);
    const other = await makeUser();
    const otherOrg = await Organization.create({ name: 'O2', slug: `oc2-${seq}` });
    await Membership.create({ userId: other._id, organizationId: otherOrg._id, role: 'ORG_ADMIN', status: 'active' });
    const otherToken = signAccessToken({ id: String(other._id), authVersion: other.authVersion });
    expect((await request(app).get(`/api/v1/counters/${f.counter._id}/current`).set(auth(otherToken))).status).toBe(404);
  });
});
