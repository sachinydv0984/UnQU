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
import { Counter } from '../src/models/counter.model.js';
import { Ticket } from '../src/models/ticket.model.js';
import { ProcessLog } from '../src/models/processLog.model.js';
import { OperatorAssignment } from '../src/models/operatorAssignment.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeTenant(role: 'ORG_ADMIN' | 'OPERATOR' = 'ORG_ADMIN') {
  seq += 1;
  const user = await User.create({
    name: `User ${seq}`,
    email: `cn${seq}@example.com`,
    passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `Org ${seq}`,
    slug: `cn-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role, status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { user, org, token };
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const callNextPath = (counterId: Types.ObjectId | string) =>
  `/api/v1/counters/${counterId}/call-next`;
const issuePath = (eventId: Types.ObjectId | string) => `/api/v1/events/${eventId}/tickets`;

/**
 * Issuable fixture with a counter wired BOTH ways: counter.stepKeys covers
 * steps a+b; version steps list counter._id in counterIds.
 */
async function makeCounterFixture(opts: { stepKeys?: string[]; counterIds?: boolean; counterStatus?: string } = {}) {
  const t = await makeTenant();
  const event = await Event.create({
    organizationId: t.org._id,
    name: `Event ${seq}`,
    tokenPrefix: 'TKT',
    status: 'active',
  });
  const workflow = await Workflow.create({
    organizationId: t.org._id,
    eventId: event._id,
    name: `WF ${seq}`,
    status: 'active',
  });
  const counter = await Counter.create({
    organizationId: t.org._id,
    eventId: event._id,
    name: `Counter ${seq}`,
    code: `C${seq}`,
    status: opts.counterStatus ?? 'active',
    stepKeys: opts.stepKeys ?? ['a', 'b'],
  });
  const cids = opts.counterIds === false ? [] : [counter._id];
  const version = await WorkflowVersion.create({
    organizationId: t.org._id,
    workflowId: workflow._id,
    versionNumber: 1,
    status: 'PUBLISHED',
    steps: [
      { key: 'a', name: 'A', position: 0, estimatedDurationSec: 60, enabled: true, counterIds: cids },
      { key: 'b', name: 'B', position: 1, estimatedDurationSec: 60, enabled: true, counterIds: cids },
    ],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  return { ...t, event, workflow, version, counter };
}

const issue = (token: string, eventId: Types.ObjectId) =>
  request(app).post(issuePath(eventId)).set(auth(token)).send({});
const callNext = (token: string, counterId: Types.ObjectId | string) =>
  request(app).post(callNextPath(counterId)).set(auth(token)).send({});

describe('call-next (UNQU-406)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('FIFO claim: successive calls return TKT-1, TKT-2, TKT-3 in order; then QUEUE_EMPTY', async () => {
    const fx = await makeCounterFixture();
    await issue(fx.token, fx.event._id);
    await issue(fx.token, fx.event._id);
    await issue(fx.token, fx.event._id);

    for (const expected of ['TKT-1', 'TKT-2', 'TKT-3']) {
      const res = await callNext(fx.token, fx.counter._id);
      expect(res.status).toBe(200);
      expect(res.body.data.ticket.token).toBe(expected);
      expect(res.body.data.ticket.status).toBe('CALLED');
      expect(res.body.data.counter.code).toBe(fx.counter.code);
    }
    const empty = await callNext(fx.token, fx.counter._id);
    expect(empty.status).toBe(409);
    expect(empty.body.error.code).toBe('QUEUE_EMPTY');

    // claimed tickets are CALLED — snapshot shows them gone from waiting
    const log = await ProcessLog.find({ action: 'ticket.called' });
    expect(log).toHaveLength(3);
    expect(log.every((l) => String(l.counterId) === String(fx.counter._id))).toBe(true);
  });

  it('eligibility: counter.stepKeys gates steps; version counterIds gates counter', async () => {
    // counter serves only step 'a'
    const fx = await makeCounterFixture({ stepKeys: ['a'] });
    await issue(fx.token, fx.event._id);
    await issue(fx.token, fx.event._id);
    await issue(fx.token, fx.event._id);
    const tickets = await Ticket.find({ eventId: fx.event._id }).sort({ sequence: 1 });
    await Ticket.updateOne({ _id: tickets[1]._id }, { $set: { currentStepKey: 'b' } });
    await Ticket.updateOne({ _id: tickets[2]._id }, { $set: { currentStepKey: 'b' } });

    const r1 = await callNext(fx.token, fx.counter._id);
    expect(r1.body.data.ticket.token).toBe('TKT-1'); // only 'a' ticket eligible
    const r2 = await callNext(fx.token, fx.counter._id);
    expect(r2.status).toBe(409);
    expect(r2.body.error.code).toBe('QUEUE_EMPTY'); // 'b' tickets not served
  });

  it('version counterIds mismatch → QUEUE_EMPTY even when stepKeys match', async () => {
    const fx = await makeCounterFixture({ counterIds: false });
    await issue(fx.token, fx.event._id);
    const res = await callNext(fx.token, fx.counter._id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('QUEUE_EMPTY');
    expect((await Ticket.findOne({ eventId: fx.event._id }))?.status).toBe('WAITING');
  });

  it('disabled counter → 409 COUNTER_DISABLED; empty stepKeys → QUEUE_EMPTY', async () => {
    const disabled = await makeCounterFixture({ counterStatus: 'disabled' });
    await issue(disabled.token, disabled.event._id);
    const res = await callNext(disabled.token, disabled.counter._id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('COUNTER_DISABLED');

    const noSteps = await makeCounterFixture({ stepKeys: [] });
    await issue(noSteps.token, noSteps.event._id);
    const res2 = await callNext(noSteps.token, noSteps.counter._id);
    expect(res2.status).toBe(409);
    expect(res2.body.error.code).toBe('QUEUE_EMPTY');
  });

  it('non-WAITING tickets never claimed; event scoping holds', async () => {
    const fx = await makeCounterFixture();
    const other = await makeCounterFixture(); // separate event+counter
    await issue(fx.token, fx.event._id);
    await issue(fx.token, fx.event._id);
    await issue(other.token, other.event._id);

    // mark first fx ticket CALLED manually → call-next picks second
    const first = await Ticket.findOne({ eventId: fx.event._id }).sort({ sequence: 1 });
    await Ticket.updateOne({ _id: first!._id }, { $set: { status: 'CALLED' } });
    const res = await callNext(fx.token, fx.counter._id);
    expect(res.body.data.ticket.token).toBe('TKT-2');

    // fx counter sees nothing in other event → but other event HAS a ticket;
    // other counter claims its own
    const resOther = await callNext(other.token, other.counter._id);
    expect(resOther.body.data.ticket.token).toBe('TKT-1');
    // fx counter now empty
    expect((await callNext(fx.token, fx.counter._id)).status).toBe(409);
  });

  it('security: 401/400/404/403 chain; cross-tenant counter → 404; OPERATOR allowed', async () => {
    const fx = await makeCounterFixture();
    const other = await makeTenant();
    const op = await makeTenant('OPERATOR');

    expect((await request(app).post(callNextPath(fx.counter._id))).status).toBe(401);
    expect((await callNext(other.token, fx.counter._id)).status).toBe(404);
    expect((await callNext(fx.token, new Types.ObjectId())).status).toBe(404);
    expect((await request(app).post('/api/v1/counters/bad-id/call-next').set(auth(fx.token))).status).toBe(400);

    const sus = await makeCounterFixture();
    await Organization.updateOne({ _id: sus.org._id }, { $set: { status: 'suspended' } });
    expect((await callNext(sus.token, sus.counter._id)).status).toBe(403);

    // OPERATOR holds queue:operate → may call-next (assignment check = UNQU-505/507)
    const opFx = await (async () => {
      const t = await makeTenant('OPERATOR');
      const event = await Event.create({ organizationId: t.org._id, name: 'OpE', tokenPrefix: 'OP', status: 'active' });
      const wf = await Workflow.create({ organizationId: t.org._id, eventId: event._id, name: 'OpW', status: 'active' });
      const counter = await Counter.create({
        organizationId: t.org._id, eventId: event._id, name: 'OpC', code: 'OPC',
        status: 'active', stepKeys: ['a'],
      });
      const v = await WorkflowVersion.create({
        organizationId: t.org._id, workflowId: wf._id, versionNumber: 1, status: 'PUBLISHED',
        steps: [{ key: 'a', name: 'A', position: 0, estimatedDurationSec: 60, enabled: true, counterIds: [counter._id] }],
        publishedAt: new Date(),
      });
      await Workflow.updateOne({ _id: wf._id }, { $set: { activeVersionId: v._id } });
      // UNQU-507: OPERATOR needs an active assignment to call-next.
      await OperatorAssignment.create({
        organizationId: t.org._id, counterId: counter._id, userId: t.user._id,
        assignedBy: t.user._id, assignedAt: new Date(), status: 'active',
      });
      return { ...t, event, counter };
    })();
    await request(app).post(issuePath(opFx.event._id)).set(auth(opFx.token)).send({});
    // OPERATOR lacks queue:operate? — OPERATOR HAS queue:operate; issue needs it too ✓
    const opRes = await callNext(opFx.token, opFx.counter._id);
    expect(opRes.status).toBe(200);
    void op;
  });

  it('concurrency: 5 parallel call-next, 3 tickets → 3 distinct claims, 2 QUEUE_EMPTY, no double-assign', async () => {
    const fx = await makeCounterFixture();
    await issue(fx.token, fx.event._id);
    await issue(fx.token, fx.event._id);
    await issue(fx.token, fx.event._id);

    const results = await Promise.all(
      Array.from({ length: 5 }, () => callNext(fx.token, fx.counter._id)),
    );
    const ok = results.filter((r) => r.status === 200);
    const empty = results.filter((r) => r.status === 409);
    expect(ok).toHaveLength(3);
    expect(empty).toHaveLength(2);
    expect(empty.every((r) => r.body.error.code === 'QUEUE_EMPTY')).toBe(true);
    const tokens = ok.map((r) => r.body.data.ticket.token).sort();
    expect(tokens).toEqual(['TKT-1', 'TKT-2', 'TKT-3']);

    const statuses = await Ticket.find({ eventId: fx.event._id }).sort({ sequence: 1 });
    expect(statuses.map((t) => t.status)).toEqual(['CALLED', 'CALLED', 'CALLED']);
    expect(await ProcessLog.countDocuments({ action: 'ticket.called' })).toBe(3);
  });

  it('concurrency: two counters same event, disjoint step coverage → independent claims', async () => {
    const fx = await makeCounterFixture();
    // second counter serves only 'b'
    const counterB = await Counter.create({
      organizationId: fx.org._id, eventId: fx.event._id, name: 'CB', code: 'CB1',
      status: 'active', stepKeys: ['b'],
    });
    // add counterB to step b's counterIds
    await WorkflowVersion.updateOne(
      { _id: fx.version._id },
      { $set: { 'steps.1.counterIds': [fx.counter._id, counterB._id] } },
    );
    await issue(fx.token, fx.event._id);
    await issue(fx.token, fx.event._id);
    const tickets = await Ticket.find({ eventId: fx.event._id }).sort({ sequence: 1 });
    await Ticket.updateOne({ _id: tickets[1]._id }, { $set: { currentStepKey: 'b' } });

    const [ra, rb] = await Promise.all([
      callNext(fx.token, fx.counter._id),
      callNext(fx.token, counterB._id),
    ]);
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(200);
    expect(ra.body.data.ticket.token).not.toBe(rb.body.data.ticket.token);
    // counter A claims TKT-1 (step a); counter B claims TKT-2 (step b)
    expect(ra.body.data.ticket.token).toBe('TKT-1');
    expect(rb.body.data.ticket.token).toBe('TKT-2');
  });

  it('failure injection: ProcessLog failure aborts claim — ticket stays WAITING, no log', async () => {
    const fx = await makeCounterFixture();
    await issue(fx.token, fx.event._id);
    const spy = vi.spyOn(ProcessLog, 'create').mockRejectedValueOnce(new Error('forced log failure'));
    const res = await callNext(fx.token, fx.counter._id);
    spy.mockRestore();
    expect(res.status).toBe(500);
    const tk = await Ticket.findOne({ eventId: fx.event._id });
    expect(tk?.status).toBe('WAITING');
    expect(await ProcessLog.countDocuments({ action: 'ticket.called' })).toBe(0);
    // retry succeeds
    const retry = await callNext(fx.token, fx.counter._id);
    expect(retry.status).toBe(200);
    expect(retry.body.data.ticket.status).toBe('CALLED');
  });
});
