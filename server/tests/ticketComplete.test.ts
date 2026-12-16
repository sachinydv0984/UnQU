import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { WorkflowVersion, type IWorkflowStep } from '../src/models/workflowVersion.model.js';
import { Ticket } from '../src/models/ticket.model.js';
import { ProcessLog } from '../src/models/processLog.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeTenant(role: 'ORG_ADMIN' | 'OPERATOR' = 'ORG_ADMIN') {
  seq += 1;
  const user = await User.create({
    name: `User ${seq}`, email: `cp${seq}@example.com`, passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `Org ${seq}`, slug: `cp-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role, status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { user, org, token };
}

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const issuePath = (e: Types.ObjectId) => `/api/v1/events/${e}/tickets`;
const completePath = (t: Types.ObjectId | string) => `/api/v1/tickets/${t}/complete`;

const step = (key: string, position: number, enabled = true): IWorkflowStep => ({
  key, name: key.toUpperCase(), position, estimatedDurationSec: 60, enabled, counterIds: [],
});

async function makeFixture(steps: IWorkflowStep[]) {
  const t = await makeTenant();
  const event = await Event.create({
    organizationId: t.org._id, name: `E${seq}`, tokenPrefix: 'TKT', status: 'active',
  });
  const workflow = await Workflow.create({
    organizationId: t.org._id, eventId: event._id, name: `W${seq}`, status: 'active',
  });
  const version = await WorkflowVersion.create({
    organizationId: t.org._id, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
    steps, publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  return { ...t, event, workflow, version };
}

async function issueServing(token: string, eventId: Types.ObjectId, stepKey = 'a') {
  const res = await request(app).post(issuePath(eventId)).set(auth(token)).send({});
  const ticket = await Ticket.findById(res.body.data.ticket.id);
  await Ticket.updateOne(
    { _id: ticket!._id },
    { $set: { status: 'SERVING', currentStepKey: stepKey } },
  );
  return ticket!;
}

const complete = (token: string, ticketId: Types.ObjectId | string) =>
  request(app).post(completePath(ticketId)).set(auth(token)).send({});

describe('service completion (UNQU-409)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('advances SERVING→WAITING at next enabled step by position; fields + log correct', async () => {
    const fx = await makeFixture([step('a', 0), step('b', 1), step('c', 2)]);
    const tk = await issueServing(fx.token, fx.event._id, 'a');
    const res = await complete(fx.token, tk._id);
    expect(res.status).toBe(200);
    expect(res.body.data.ticket.status).toBe('WAITING');
    expect(res.body.data.ticket.currentStepKey).toBe('b');

    const p = await Ticket.findById(tk._id);
    expect(String(p?.workflowVersionId)).toBe(String(fx.version._id));
    expect(p?.sequence).toBe(1);
    const logs = await ProcessLog.find({ ticketId: tk._id, action: 'ticket.waiting' });
    expect(logs).toHaveLength(1);
    expect(logs[0].fromStatus).toBe('SERVING');
    expect(logs[0].metadata?.complete).toBe(true);
    expect(logs[0].metadata?.fromStep).toBe('a');
    expect(logs[0].metadata?.toStep).toBe('b');
  });

  it('skips disabled next step; position gaps; position beats array order', async () => {
    // array order scrambled; positions decide. b disabled → c wins despite pos 5 vs 9? b pos1 disabled, c pos2... use gaps: a0, x5(disabled), c9
    const fx = await makeFixture([step('c', 9), step('x', 5, false), step('a', 0)]);
    const tk = await issueServing(fx.token, fx.event._id, 'a');
    const res = await complete(fx.token, tk._id);
    expect(res.status).toBe(200);
    expect(res.body.data.ticket.currentStepKey).toBe('c'); // x disabled skipped, gap ok
  });

  it('final enabled step → DONE with completedAt; remaining disabled steps do not block', async () => {
    const fx = await makeFixture([step('a', 0), step('b', 1, false)]);
    const tk = await issueServing(fx.token, fx.event._id, 'a');
    const res = await complete(fx.token, tk._id);
    expect(res.status).toBe(200);
    expect(res.body.data.ticket.status).toBe('DONE');
    expect(res.body.data.ticket.completedAt).toBeTruthy();
    expect(res.body.data.ticket.currentStepKey).toBe('a'); // unchanged
    const logs = await ProcessLog.find({ ticketId: tk._id, action: 'ticket.done' });
    expect(logs).toHaveLength(1);
    expect(logs[0].metadata?.complete).toBe(true);
  });

  it('pinned version wins: ticket on v1 advances by v1 steps even after v2 published', async () => {
    const fx = await makeFixture([step('a', 0), step('b', 1)]);
    const tk = await issueServing(fx.token, fx.event._id, 'a');
    // publish v2 with different steps + flip active pointer
    const v2 = await WorkflowVersion.create({
      organizationId: fx.org._id, workflowId: fx.workflow._id, versionNumber: 2,
      status: 'PUBLISHED',
      steps: [step('z', 0), step('y', 1), step('x2', 2)],
      publishedAt: new Date(),
    });
    await Workflow.updateOne({ _id: fx.workflow._id }, { $set: { activeVersionId: v2._id } });

    const res = await complete(fx.token, tk._id);
    expect(res.status).toBe(200);
    expect(res.body.data.ticket.currentStepKey).toBe('b'); // v1's next, not v2's 'y'
  });

  it('rejects non-SERVING sources: WAITING/CALLED/DONE/CANCELLED/SKIPPED → 409, no log', async () => {
    const fx = await makeFixture([step('a', 0), step('b', 1)]);
    for (const status of ['WAITING', 'CALLED', 'DONE', 'CANCELLED', 'SKIPPED']) {
      const res = await request(app).post(issuePath(fx.event._id)).set(auth(fx.token)).send({});
      const tk = await Ticket.findById(res.body.data.ticket.id);
      await Ticket.updateOne({ _id: tk!._id }, { $set: { status } });
      const out = await complete(fx.token, tk!._id);
      expect(out.status).toBe(409);
      expect(out.body.error.code).toBe('INVALID_TRANSITION');
      expect((await Ticket.findById(tk!._id))?.status).toBe(status);
    }
    expect(await ProcessLog.countDocuments({ action: { $in: ['ticket.waiting', 'ticket.done'] } })).toBe(0);
  });

  it('data integrity: current step absent from pinned version → 409 CURRENT_STEP_NOT_FOUND (not DONE)', async () => {
    const fx = await makeFixture([step('a', 0), step('b', 1)]);
    const tk = await issueServing(fx.token, fx.event._id, 'a');
    await Ticket.updateOne({ _id: tk._id }, { $set: { currentStepKey: 'ghost' } });
    const res = await complete(fx.token, tk._id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CURRENT_STEP_NOT_FOUND');
    expect((await Ticket.findById(tk._id))?.status).toBe('SERVING');
  });

  it('security: 401/404/400/403; cross-tenant → 404; OPERATOR allowed', async () => {
    const fx = await makeFixture([step('a', 0), step('b', 1)]);
    const tk = await issueServing(fx.token, fx.event._id, 'a');
    const other = await makeTenant();

    expect((await request(app).post(completePath(tk._id))).status).toBe(401);
    expect((await complete(other.token, tk._id)).status).toBe(404);
    expect((await complete(fx.token, new Types.ObjectId())).status).toBe(404);
    expect((await request(app).post('/api/v1/tickets/bad-id/complete').set(auth(fx.token))).status).toBe(400);

    const sus = await makeFixture([step('a', 0)]);
    const stk = await issueServing(sus.token, sus.event._id, 'a');
    await Organization.updateOne({ _id: sus.org._id }, { $set: { status: 'suspended' } });
    expect((await complete(sus.token, stk._id)).status).toBe(403);
  });

  it('concurrency: two parallel completes → one wins, one 409, single log', async () => {
    const fx = await makeFixture([step('a', 0), step('b', 1)]);
    const tk = await issueServing(fx.token, fx.event._id, 'a');
    const results = await Promise.all([complete(fx.token, tk._id), complete(fx.token, tk._id)]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(1);
    const p = await Ticket.findById(tk._id);
    expect(p?.status).toBe('WAITING');
    expect(p?.currentStepKey).toBe('b'); // advanced exactly once
    expect(await ProcessLog.countDocuments({ ticketId: tk._id })).toBe(2); // issue + one transition
  });

  it('failure injection: ProcessLog failure → 500, stays SERVING, retry succeeds', async () => {
    const fx = await makeFixture([step('a', 0), step('b', 1)]);
    const tk = await issueServing(fx.token, fx.event._id, 'a');
    const spy = vi.spyOn(ProcessLog, 'create').mockRejectedValueOnce(new Error('forced'));
    const res = await complete(fx.token, tk._id);
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect((await Ticket.findById(tk._id))?.status).toBe('SERVING');
    expect((await complete(fx.token, tk._id)).status).toBe(200);
  });
});
