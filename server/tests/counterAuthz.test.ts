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
import { WorkflowVersion, type IWorkflowStep } from '../src/models/workflowVersion.model.js';
import { Counter } from '../src/models/counter.model.js';
import { OperatorAssignment } from '../src/models/operatorAssignment.model.js';
import { Ticket } from '../src/models/ticket.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const step = (key: string, position: number, counterIds: Types.ObjectId[]): IWorkflowStep => ({
  key, name: key.toUpperCase(), position, estimatedDurationSec: 60, enabled: true, counterIds,
});

async function makeUser() {
  seq += 1;
  return User.create({
    name: `User ${seq}`, email: `ca${seq}@example.com`, passwordHash: hashPassword('password-123'),
  });
}

async function makeMember(orgId: Types.ObjectId, role: 'ORG_ADMIN' | 'OPERATOR', name: string) {
  const user = await makeUser();
  await Membership.create({ userId: user._id, organizationId: orgId, role, status: 'active' });
  return { user, token: signAccessToken({ id: String(user._id), authVersion: user.authVersion }) };
}

/** Admin-owned org + event + published 2-step workflow; counters created per test. */
async function makeOrg() {
  seq += 1;
  const adminUser = await makeUser();
  const org = await Organization.create({
    name: `Org ${seq}`, slug: `ca-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: adminUser._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const adminToken = signAccessToken({ id: String(adminUser._id), authVersion: adminUser.authVersion });
  const event = await Event.create({
    organizationId: org._id, name: `E${seq}`, tokenPrefix: 'TKT', status: 'active',
  });
  return { org, adminUser, adminToken, event };
}

async function makeCounter(orgId: Types.ObjectId, eventId: Types.ObjectId, code: string, stepKeys = ['a', 'b']) {
  return Counter.create({
    organizationId: orgId, eventId, name: code, code, status: 'active', stepKeys,
  });
}

async function publishWorkflow(orgId: Types.ObjectId, eventId: Types.ObjectId, aC: Types.ObjectId[], bC: Types.ObjectId[] = []) {
  const workflow = await Workflow.create({
    organizationId: orgId, eventId, name: `W${++seq}`, status: 'active',
  });
  const version = await WorkflowVersion.create({
    organizationId: orgId, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
    steps: [step('a', 0, aC), step('b', 1, bC)], publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  return { workflow, version };
}

const assign = (orgId: Types.ObjectId, counterId: Types.ObjectId, userId: Types.ObjectId, extra: object = {}) =>
  OperatorAssignment.create({
    organizationId: orgId, counterId, userId, assignedBy: userId,
    assignedAt: new Date(), status: 'active', ...extra,
  });

const issue = (t: string, e: Types.ObjectId) =>
  request(app).post(`/api/v1/events/${e}/tickets`).set(auth(t)).send({});
const callNext = (t: string, c: Types.ObjectId) =>
  request(app).post(`/api/v1/counters/${c}/call-next`).set(auth(t)).send({});
const serve = (t: string, tk: Types.ObjectId) =>
  request(app).post(`/api/v1/tickets/${tk}/serve`).set(auth(t)).send({});
const recall = (t: string, tk: Types.ObjectId) =>
  request(app).post(`/api/v1/tickets/${tk}/recall`).set(auth(t)).send({});
const complete = (t: string, tk: Types.ObjectId) =>
  request(app).post(`/api/v1/tickets/${tk}/complete`).set(auth(t)).send({});

describe('counter-level operator authorization (UNQU-507 / BR-Q-10)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('call-next: OPERATOR without assignment → 403 COUNTER_NOT_ASSIGNED; with → 200', async () => {
    const { org, event } = await makeOrg();
    const op = await makeMember(org._id, 'OPERATOR', 'op');
    const counter = await makeCounter(org._id, event._id, 'C1');
    await publishWorkflow(org._id, event._id, [counter._id]);
    await issue(op.token, event._id);

    const denied = await callNext(op.token, counter._id);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('COUNTER_NOT_ASSIGNED');

    await assign(org._id, counter._id, op.user._id);
    const ok = await callNext(op.token, counter._id);
    expect(ok.status).toBe(200);
    expect(ok.body.data.ticket.status).toBe('CALLED');
  });

  it('ticket ops use the CALLING counter: assigned-to-B cannot serve/recall/complete ticket called by A', async () => {
    const { org, adminToken, event } = await makeOrg();
    const opA = await makeMember(org._id, 'OPERATOR', 'opA');
    const opB = await makeMember(org._id, 'OPERATOR', 'opB');
    const cA = await makeCounter(org._id, event._id, 'CA');
    const cB = await makeCounter(org._id, event._id, 'CB');
    await publishWorkflow(org._id, event._id, [cA._id, cB._id]);
    await assign(org._id, cA._id, opA.user._id);
    await assign(org._id, cB._id, opB.user._id);

    const issued = await issue(adminToken, event._id);
    const tk = new Types.ObjectId(issued.body.data.ticket.id);
    await callNext(opA.token, cA._id); // claimed by counter A

    // opB (assigned to B only) cannot touch A's ticket at any stage
    for (const op of [serve, recall, complete]) {
      const res = await op(opB.token, tk);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('COUNTER_NOT_ASSIGNED');
    }
    // opA can serve; opB still blocked on complete after serve
    expect((await serve(opA.token, tk)).status).toBe(200);
    expect((await complete(opB.token, tk)).status).toBe(403);
    expect((await complete(opA.token, tk)).status).toBe(200);
  });

  it('revoked / expired / not-yet-valid / suspended-membership assignments all deny', async () => {
    const { org, event } = await makeOrg();
    const op = await makeMember(org._id, 'OPERATOR', 'op');
    const counter = await makeCounter(org._id, event._id, 'C1');
    await publishWorkflow(org._id, event._id, [counter._id]);
    await issue(op.token, event._id);

    // revoked
    const a1 = await assign(org._id, counter._id, op.user._id);
    await OperatorAssignment.updateOne({ _id: a1._id }, { $set: { status: 'removed' } });
    expect((await callNext(op.token, counter._id)).status).toBe(403);

    // expired (validUntil past)
    await assign(org._id, counter._id, op.user._id, {
      validFrom: new Date(Date.now() - 7200e3), validUntil: new Date(Date.now() - 3600e3),
    });
    expect((await callNext(op.token, counter._id)).status).toBe(403);

    // not-yet-valid (validFrom future)
    await OperatorAssignment.updateMany({ counterId: counter._id, userId: op.user._id }, { $set: { status: 'removed' } });
    await assign(org._id, counter._id, op.user._id, {
      validFrom: new Date(Date.now() + 3600e3),
    });
    expect((await callNext(op.token, counter._id)).status).toBe(403);

    // suspended membership: tenantContext denies before the service runs →
    // uniform 404 (same as any non-member), stronger than a service-level 403.
    await OperatorAssignment.updateMany({ counterId: counter._id, userId: op.user._id }, { $set: { status: 'removed' } });
    await assign(org._id, counter._id, op.user._id);
    await Membership.updateOne({ userId: op.user._id }, { $set: { status: 'suspended' } });
    expect((await callNext(op.token, counter._id)).status).toBe(404);
  });

  it('ORG_ADMIN bypasses assignment check; re-grant restores access', async () => {
    const { org, adminToken, event } = await makeOrg();
    const counter = await makeCounter(org._id, event._id, 'C1');
    await publishWorkflow(org._id, event._id, [counter._id]);
    await issue(adminToken, event._id);
    // admin has NO assignment — still allowed (admin ceiling)
    expect((await callNext(adminToken, counter._id)).status).toBe(200);

    // operator: grant → deny-after-revoke → re-grant → allowed
    const op = await makeMember(org._id, 'OPERATOR', 'op');
    await issue(op.token, event._id);
    const a = await assign(org._id, counter._id, op.user._id);
    expect((await callNext(op.token, counter._id)).status).toBe(200);
    await OperatorAssignment.updateOne({ _id: a._id }, { $set: { status: 'removed' } });
    await issue(op.token, event._id);
    expect((await callNext(op.token, counter._id)).status).toBe(403);
    await assign(org._id, counter._id, op.user._id); // reactivate path
    expect((await callNext(op.token, counter._id)).status).toBe(200);
  });

  it('regression: dual eligibility (UNQU-503) still enforced for assigned operator', async () => {
    const { org, event } = await makeOrg();
    const op = await makeMember(org._id, 'OPERATOR', 'op');
    const c1 = await makeCounter(org._id, event._id, 'C1');
    // step 'a' does NOT list c1 in counterIds → assigned but ineligible
    await publishWorkflow(org._id, event._id, [], [c1._id]);
    await assign(org._id, c1._id, op.user._id);
    await issue(op.token, event._id);
    const res = await callNext(op.token, c1._id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('QUEUE_EMPTY'); // authz passed; eligibility failed
  });
});
