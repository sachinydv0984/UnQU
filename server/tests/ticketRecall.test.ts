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
import { WorkflowVersion } from '../src/models/workflowVersion.model.js';
import { Ticket } from '../src/models/ticket.model.js';
import { ProcessLog } from '../src/models/processLog.model.js';
import { Counter } from '../src/models/counter.model.js';
import { OperatorAssignment } from '../src/models/operatorAssignment.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeTenant(role: 'ORG_ADMIN' | 'OPERATOR' = 'ORG_ADMIN') {
  seq += 1;
  const user = await User.create({
    name: `User ${seq}`,
    email: `rc${seq}@example.com`,
    passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `Org ${seq}`,
    slug: `rc-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role, status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { user, org, token };
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const recallPath = (ticketId: Types.ObjectId | string) => `/api/v1/tickets/${ticketId}/recall`;
const issuePath = (eventId: Types.ObjectId | string) => `/api/v1/events/${eventId}/tickets`;
const queuePath = (eventId: Types.ObjectId | string) => `/api/v1/events/${eventId}/queue`;

async function makeIssuable() {
  const t = await makeTenant();
  const event = await Event.create({
    organizationId: t.org._id, name: `Event ${seq}`, tokenPrefix: 'TKT', status: 'active',
  });
  const workflow = await Workflow.create({
    organizationId: t.org._id, eventId: event._id, name: `WF ${seq}`, status: 'active',
  });
  const version = await WorkflowVersion.create({
    organizationId: t.org._id, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
    steps: [{ key: 'a', name: 'A', position: 0, estimatedDurationSec: 60, enabled: true, counterIds: [] }],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  return { ...t, event, workflow, version };
}

async function issueAndCall(token: string, eventId: Types.ObjectId) {
  const res = await request(app).post(issuePath(eventId)).set(auth(token)).send({});
  const ticket = await Ticket.findById(res.body.data.ticket.id);
  await Ticket.updateOne({ _id: ticket!._id }, { $set: { status: 'CALLED' } });
  return ticket!;
}

const recall = (token: string, ticketId: Types.ObjectId | string) =>
  request(app).post(recallPath(ticketId)).set(auth(token)).send({});

describe('ticket recall (UNQU-407)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('CALLED→WAITING: success, fields preserved, one ProcessLog entry', async () => {
    const fx = await makeIssuable();
    const tk = await issueAndCall(fx.token, fx.event._id);
    const res = await recall(fx.token, tk._id);
    expect(res.status).toBe(200);
    expect(res.body.data.ticket.status).toBe('WAITING');
    expect(res.body.data.ticket.token).toBe('TKT-1');
    expect(res.body.data.ticket.currentStepKey).toBe('a');

    const persisted = await Ticket.findById(tk._id);
    expect(String(persisted?.workflowVersionId)).toBe(String(fx.version._id));
    expect(persisted?.sequence).toBe(1);
    expect(new Date(persisted!.stepEnteredAt).getTime()).toBeGreaterThanOrEqual(
      new Date(tk.stepEnteredAt).getTime(),
    );

    const logs = await ProcessLog.find({ ticketId: tk._id, action: 'ticket.waiting' });
    expect(logs).toHaveLength(1);
    expect(logs[0].fromStatus).toBe('CALLED');
    expect(logs[0].toStatus).toBe('WAITING');
    expect(logs[0].metadata?.recall).toBe(true);
  });

  it('recalled ticket re-enters at BACK of queue (stepEnteredAt resets)', async () => {
    const fx = await makeIssuable();
    const t1 = await issueAndCall(fx.token, fx.event._id); // TKT-1 CALLED
    await request(app).post(issuePath(fx.event._id)).set(auth(fx.token)).send({}); // TKT-2 WAITING

    await recall(fx.token, t1._id);
    const snap = await request(app).get(queuePath(fx.event._id)).set(auth(fx.token));
    const waiting = snap.body.data.queue[0].waiting as { token: string; position: number }[];
    expect(waiting.map((t) => t.token)).toEqual(['TKT-2', 'TKT-1']); // recalled goes last
    expect(waiting.map((t) => t.position)).toEqual([1, 2]);
  });

  it('rejects non-CALLED sources: WAITING/SERVING/SKIPPED/DONE/CANCELLED → 409, no log', async () => {
    const fx = await makeIssuable();
    const statuses: [string, string][] = [
      ['WAITING', 'a'],
      ['SERVING', 'a'],
      ['SKIPPED', 'a'],
      ['DONE', 'a'],
      ['CANCELLED', 'a'],
    ];
    for (const [status] of statuses) {
      const res = await request(app).post(issuePath(fx.event._id)).set(auth(fx.token)).send({});
      const tk = await Ticket.findById(res.body.data.ticket.id);
      await Ticket.updateOne({ _id: tk!._id }, { $set: { status } });
      const out = await recall(fx.token, tk!._id);
      expect(out.status).toBe(409);
      expect(out.body.error.code).toBe('INVALID_TRANSITION');
      expect((await Ticket.findById(tk!._id))?.status).toBe(status);
    }
    expect(await ProcessLog.countDocuments({ action: 'ticket.waiting' })).toBe(0);
  });

  it('security: 401/404/400/403 chain; cross-tenant ticket → 404; OPERATOR allowed', async () => {
    const fx = await makeIssuable();
    const tk = await issueAndCall(fx.token, fx.event._id);
    const other = await makeTenant();
    const op = await makeTenant('OPERATOR');

    expect((await request(app).post(recallPath(tk._id))).status).toBe(401);
    expect((await recall(other.token, tk._id)).status).toBe(404);
    expect((await recall(fx.token, new Types.ObjectId())).status).toBe(404);
    expect((await request(app).post('/api/v1/tickets/bad-id/recall').set(auth(fx.token))).status).toBe(400);

    const sus = await makeIssuable();
    const stk = await issueAndCall(sus.token, sus.event._id);
    await Organization.updateOne({ _id: sus.org._id }, { $set: { status: 'suspended' } });
    expect((await recall(sus.token, stk._id)).status).toBe(403);

    // OPERATOR holds queue:operate → allowed (assignment check UNQU-505/507)
    const opTk = await (async () => {
      const event = await Event.create({ organizationId: op.org._id, name: 'OpE', tokenPrefix: 'OP', status: 'active' });
      const wf = await Workflow.create({ organizationId: op.org._id, eventId: event._id, name: 'OpW', status: 'active' });
      const v = await WorkflowVersion.create({
        organizationId: op.org._id, workflowId: wf._id, versionNumber: 1, status: 'PUBLISHED',
        steps: [{ key: 'a', name: 'A', position: 0, estimatedDurationSec: 60, enabled: true, counterIds: [] }],
        publishedAt: new Date(),
      });
      await Workflow.updateOne({ _id: wf._id }, { $set: { activeVersionId: v._id } });
      const res = await request(app).post(issuePath(event._id)).set(auth(op.token)).send({});
      const t = await Ticket.findById(res.body.data.ticket.id);
      // UNQU-507: operator authz needs a calling counter — create one, assign
      // the operator, and record the ticket.called log that establishes it.
      const counter = await Counter.create({
        organizationId: op.org._id, eventId: event._id, name: 'OpC', code: 'OPC',
        status: 'active', stepKeys: ['a'],
      });
      await OperatorAssignment.create({
        organizationId: op.org._id, counterId: counter._id, userId: op.user._id,
        assignedBy: op.user._id, assignedAt: new Date(), status: 'active',
      });
      await Ticket.updateOne({ _id: t!._id }, { $set: { status: 'CALLED' } });
      await ProcessLog.create({
        organizationId: op.org._id, ticketId: t!._id, eventId: event._id,
        action: 'ticket.called', actorType: 'USER', actorId: op.user._id,
        counterId: counter._id, occurredAt: new Date(),
      });
      return t!;
    })();
    expect((await recall(op.token, opTk._id)).status).toBe(200);
  });

  it('concurrency: two parallel recalls → one 200, one 409, single log', async () => {
    const fx = await makeIssuable();
    const tk = await issueAndCall(fx.token, fx.event._id);
    const results = await Promise.all([recall(fx.token, tk._id), recall(fx.token, tk._id)]);
    const ok = results.filter((r) => r.status === 200);
    const bad = results.filter((r) => r.status === 409);
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    expect((await Ticket.findById(tk._id))?.status).toBe('WAITING');
    expect(await ProcessLog.countDocuments({ ticketId: tk._id, action: 'ticket.waiting' })).toBe(1);
  });

  it('failure injection: ProcessLog failure → 500, ticket stays CALLED, retry succeeds', async () => {
    const fx = await makeIssuable();
    const tk = await issueAndCall(fx.token, fx.event._id);
    const spy = vi.spyOn(ProcessLog, 'create').mockRejectedValueOnce(new Error('forced log failure'));
    const res = await recall(fx.token, tk._id);
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect((await Ticket.findById(tk._id))?.status).toBe('CALLED');
    expect(await ProcessLog.countDocuments({ action: 'ticket.waiting' })).toBe(0);
    expect((await recall(fx.token, tk._id)).status).toBe(200);
  });
});
