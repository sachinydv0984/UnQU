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
import { Ticket } from '../src/models/ticket.model.js';
import { ProcessLog } from '../src/models/processLog.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeTenant() {
  seq += 1;
  const user = await User.create({
    name: `User ${seq}`, email: `wp${seq}@example.com`, passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `Org ${seq}`, slug: `wp-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { user, org, token };
}

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const step = (key: string, position: number, enabled = true, counterIds: Types.ObjectId[] = []): IWorkflowStep => ({
  key, name: key.toUpperCase(), position, estimatedDurationSec: 60, enabled, counterIds,
});

/**
 * Version: a(0) → b(1, DISABLED) → c(2) → d(3). Counter serves a,c,d.
 */
async function makeProgressionFixture() {
  const t = await makeTenant();
  const event = await Event.create({
    organizationId: t.org._id, name: `E${seq}`, tokenPrefix: 'TKT', status: 'active',
  });
  const workflow = await Workflow.create({
    organizationId: t.org._id, eventId: event._id, name: `W${seq}`, status: 'active',
  });
  const counter = await Counter.create({
    organizationId: t.org._id, eventId: event._id, name: 'C1', code: 'C1',
    status: 'active', stepKeys: ['a', 'c', 'd'],
  });
  const cid = [counter._id];
  const version = await WorkflowVersion.create({
    organizationId: t.org._id, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
    steps: [step('a', 0, true, cid), step('b', 1, false, cid), step('c', 2, true, cid), step('d', 3, true, cid)],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  return { ...t, event, workflow, version, counter };
}

const post = (token: string, path: string) => request(app).post(path).set(auth(token)).send({});
const issue = (t: string, e: Types.ObjectId) => post(t, `/api/v1/events/${e}/tickets`);
const callNext = (t: string, c: Types.ObjectId) => post(t, `/api/v1/counters/${c}/call-next`);
const serve = (t: string, tk: Types.ObjectId) => post(t, `/api/v1/tickets/${tk}/serve`);
const complete = (t: string, tk: Types.ObjectId) => post(t, `/api/v1/tickets/${tk}/complete`);

async function ticketId(res: request.Response) {
  return new Types.ObjectId(res.body.data.ticket.id);
}

describe('bound-version progression (UNQU-410)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('full journey: issue→call→serve→complete advances a→c→d→DONE, skipping disabled b', async () => {
    const fx = await makeProgressionFixture();
    const { token, event, counter } = fx;

    // issue → first ENABLED step 'a' (b disabled never entered)
    const issued = await issue(token, event._id);
    expect(issued.status).toBe(201);
    expect(issued.body.data.ticket.currentStepKey).toBe('a');
    expect(issued.body.data.ticket.status).toBe('WAITING');
    const tk = await ticketId(issued);

    // step a: call → serve → complete → lands c (b skipped)
    let res = await callNext(token, counter._id);
    expect(res.body.data.ticket.token).toBe('TKT-1');
    expect(res.body.data.ticket.status).toBe('CALLED');
    res = await serve(token, tk);
    expect(res.status).toBe(200);
    expect(res.body.data.ticket.status).toBe('SERVING');
    expect(res.body.data.ticket.servingStartedAt).toBeTruthy();
    res = await complete(token, tk);
    expect(res.body.data.ticket.status).toBe('WAITING');
    expect(res.body.data.ticket.currentStepKey).toBe('c'); // b skipped

    // step c
    res = await callNext(token, counter._id);
    expect(res.body.data.ticket.status).toBe('CALLED');
    await serve(token, tk);
    res = await complete(token, tk);
    expect(res.body.data.ticket.currentStepKey).toBe('d');

    // step d → final → DONE
    res = await callNext(token, counter._id);
    await serve(token, tk);
    res = await complete(token, tk);
    expect(res.body.data.ticket.status).toBe('DONE');
    expect(res.body.data.ticket.completedAt).toBeTruthy();

    // full audit trail in order
    const logs = await ProcessLog.find({ ticketId: tk }).sort({ occurredAt: 1, _id: 1 });
    const actions = logs.map((l) => `${l.action}:${l.stepKey ?? '-'}`);
    expect(actions).toEqual([
      'ticket.issue:a',
      'ticket.called:a',
      'ticket.serving:a',
      'ticket.waiting:c',
      'ticket.called:c',
      'ticket.serving:c',
      'ticket.waiting:d',
      'ticket.called:d',
      'ticket.serving:d',
      'ticket.done:d',
    ]);
    expect(logs.every((l) => String(l.workflowVersionId) === String(fx.version._id))).toBe(true);
  });

  it('serve guards: only CALLED→SERVING; servingStartedAt set once', async () => {
    const fx = await makeProgressionFixture();
    const issued = await issue(fx.token, fx.event._id);
    const tk = await ticketId(issued);

    // WAITING ticket cannot be served
    expect((await serve(fx.token, tk)).status).toBe(409);

    await callNext(fx.token, fx.counter._id);
    const res = await serve(fx.token, tk);
    expect(res.status).toBe(200);
    expect(res.body.data.ticket.servingStartedAt).toBeTruthy();
    // second serve → INVALID_TRANSITION (SERVING→SERVING not an edge)
    expect((await serve(fx.token, tk)).status).toBe(409);
  });

  it('pinned version: v2 published mid-journey does not alter remaining progression', async () => {
    const fx = await makeProgressionFixture();
    const issued = await issue(fx.token, fx.event._id);
    const tk = await ticketId(issued);
    await callNext(fx.token, fx.counter._id);
    await serve(fx.token, tk);

    // publish v2: completely different steps, flip active pointer
    const v2 = await WorkflowVersion.create({
      organizationId: fx.org._id, workflowId: fx.workflow._id, versionNumber: 2,
      status: 'PUBLISHED',
      steps: [step('x', 0), step('y', 1)],
      publishedAt: new Date(),
    });
    await Workflow.updateOne({ _id: fx.workflow._id }, { $set: { activeVersionId: v2._id } });

    // complete on v1 → still lands 'c', not v2's 'y'
    const res = await complete(fx.token, tk);
    expect(res.body.data.ticket.currentStepKey).toBe('c');
    // and a NEW ticket binds v2 → starts at 'x'
    const issued2 = await issue(fx.token, fx.event._id);
    expect(issued2.body.data.ticket.currentStepKey).toBe('x');
    expect(String(issued2.body.data.ticket.workflowVersionId)).toBe(String(v2._id));
  });

  it('disabled first steps: issuance lands on first ENABLED step', async () => {
    const t = await makeTenant();
    const event = await Event.create({
      organizationId: t.org._id, name: `E${seq}`, tokenPrefix: 'TKT', status: 'active',
    });
    const workflow = await Workflow.create({
      organizationId: t.org._id, eventId: event._id, name: `W${seq}`, status: 'active',
    });
    const version = await WorkflowVersion.create({
      organizationId: t.org._id, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
      steps: [step('s1', 0, false), step('s2', 1, false), step('s3', 2, true)],
      publishedAt: new Date(),
    });
    await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
    const res = await issue(t.token, event._id);
    expect(res.body.data.ticket.currentStepKey).toBe('s3');
    void version;
  });
});
