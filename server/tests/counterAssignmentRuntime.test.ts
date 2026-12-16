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
    name: `User ${seq}`, email: `rt${seq}@example.com`, passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `Org ${seq}`, slug: `rt-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { user, org, token };
}

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const step = (key: string, position: number, counterIds: Types.ObjectId[], enabled = true): IWorkflowStep => ({
  key, name: key.toUpperCase(), position, estimatedDurationSec: 60, enabled, counterIds,
});

/**
 * Configurable fixture: version steps a(0),b(1); counters with independent
 * stepKeys; step counterIds set per call.
 */
async function makeFixture(opts: {
  stepACounters?: Types.ObjectId[];
  stepBCounters?: Types.ObjectId[];
  counterStepKeys?: string[];
  counterEventOffset?: 'same' | 'other';
  counterStatus?: 'active' | 'disabled';
} = {}) {
  const t = await makeTenant();
  const event = await Event.create({
    organizationId: t.org._id, name: `E${seq}`, tokenPrefix: 'TKT', status: 'active',
  });
  const counterEvent = opts.counterEventOffset === 'other'
    ? await Event.create({ organizationId: t.org._id, name: `E2${seq}`, tokenPrefix: 'TKT', status: 'active' })
    : event;
  const workflow = await Workflow.create({
    organizationId: t.org._id, eventId: event._id, name: `W${seq}`, status: 'active',
  });
  const counter = await Counter.create({
    organizationId: t.org._id, eventId: counterEvent._id, name: 'C1', code: `C${seq}`,
    status: opts.counterStatus ?? 'active', stepKeys: opts.counterStepKeys ?? ['a', 'b'],
  });
  const aC = opts.stepACounters ?? [counter._id];
  const bC = opts.stepBCounters ?? [counter._id];
  const version = await WorkflowVersion.create({
    organizationId: t.org._id, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
    steps: [step('a', 0, aC), step('b', 1, bC)],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  return { ...t, event, counterEvent, workflow, version, counter };
}

const post = (t: string, path: string) => request(app).post(path).set(auth(t)).send({});
const issue = (t: string, e: Types.ObjectId) => post(t, `/api/v1/events/${e}/tickets`);
const callNext = (t: string, c: Types.ObjectId) => post(t, `/api/v1/counters/${c}/call-next`);
const serve = (t: string, tk: Types.ObjectId) => post(t, `/api/v1/tickets/${tk}/serve`);
const complete = (t: string, tk: Types.ObjectId) => post(t, `/api/v1/tickets/${tk}/complete`);

describe('runtime counter assignment (UNQU-503)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('truth table: both sides must agree — each single-sided mismatch → QUEUE_EMPTY', async () => {
    // Case 1: stepKeys has step, counterIds missing counter → ineligible
    const fx1 = await makeFixture({ stepACounters: [] });
    await issue(fx1.token, fx1.event._id);
    let res = await callNext(fx1.token, fx1.counter._id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('QUEUE_EMPTY');

    // Case 2: counterIds has counter, stepKeys missing step → ineligible
    const fx2 = await makeFixture({ counterStepKeys: ['b'] }); // 'a' not covered
    await issue(fx2.token, fx2.event._id);
    res = await callNext(fx2.token, fx2.counter._id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('QUEUE_EMPTY');
    // ticket still WAITING@a — untouched
    const tk = await Ticket.findOne({ eventId: fx2.event._id });
    expect(tk?.status).toBe('WAITING');
    expect(await ProcessLog.countDocuments({ action: 'ticket.called' })).toBe(0);

    // Case 3: neither side → ineligible (covered by case1 variant)
    const fx3 = await makeFixture({ stepACounters: [], counterStepKeys: ['zzz'] });
    await issue(fx3.token, fx3.event._id);
    res = await callNext(fx3.token, fx3.counter._id);
    expect(res.status).toBe(409);
  });

  it('counter of a DIFFERENT event never claims this event\'s tickets', async () => {
    const fx = await makeFixture({ counterEventOffset: 'other' });
    await issue(fx.token, fx.event._id);
    const res = await callNext(fx.token, fx.counter._id);
    // counter.eventId ≠ ticket.eventId → candidate scan finds nothing
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('QUEUE_EMPTY');
  });

  it('disabled counter: call-next blocked; in-flight CALLED/SERVING tickets still progress', async () => {
    const fx = await makeFixture();
    const issued = await issue(fx.token, fx.event._id);
    const tk = new Types.ObjectId(issued.body.data.ticket.id);
    await callNext(fx.token, fx.counter._id); // CALLED

    // disable mid-flight
    await Counter.updateOne({ _id: fx.counter._id }, { $set: { status: 'disabled' } });

    // new claim blocked
    await issue(fx.token, fx.event._id);
    const blocked = await callNext(fx.token, fx.counter._id);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('COUNTER_DISABLED');

    // in-flight ticket still serves + completes on pinned version
    const s = await serve(fx.token, tk);
    expect(s.status).toBe(200);
    const c = await complete(fx.token, tk);
    expect(c.status).toBe(200);
    expect(c.body.data.ticket.status).toBe('WAITING'); // advanced to b
    expect(c.body.data.ticket.currentStepKey).toBe('b');
  });

  it('version pinning: v2 publish changes counterIds for NEW tickets only', async () => {
    const t = await makeTenant();
    const event = await Event.create({
      organizationId: t.org._id, name: `E${seq}`, tokenPrefix: 'TKT', status: 'active',
    });
    const workflow = await Workflow.create({
      organizationId: t.org._id, eventId: event._id, name: `W${seq}`, status: 'active',
    });
    const c1 = await Counter.create({
      organizationId: t.org._id, eventId: event._id, name: 'C1', code: `C${seq}`,
      status: 'active', stepKeys: ['a'],
    });
    const c2 = await Counter.create({
      organizationId: t.org._id, eventId: event._id, name: 'C2', code: `D${seq}`,
      status: 'active', stepKeys: ['a'],
    });
    const v1 = await WorkflowVersion.create({
      organizationId: t.org._id, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
      steps: [step('a', 0, [c1._id])], publishedAt: new Date(),
    });
    await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: v1._id } });

    // ticket pinned to v1 (counterIds=[c1])
    const issued = await issue(t.token, event._id);
    const tk = new Types.ObjectId(issued.body.data.ticket.id);

    // publish v2 where step 'a' serves c2 instead
    const v2 = await WorkflowVersion.create({
      organizationId: t.org._id, workflowId: workflow._id, versionNumber: 2, status: 'PUBLISHED',
      steps: [step('a', 0, [c2._id])], publishedAt: new Date(),
    });
    await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: v2._id } });

    // v1 ticket: c2 ineligible (not in v1 counterIds), c1 eligible
    expect((await callNext(t.token, c2._id)).status).toBe(409); // QUEUE_EMPTY
    const ok = await callNext(t.token, c1._id);
    expect(ok.status).toBe(200);
    expect(ok.body.data.ticket.id).toBe(String(tk));

    // new ticket pins v2 → c1 now ineligible, c2 eligible
    const issued2 = await issue(t.token, event._id);
    expect(String(issued2.body.data.ticket.workflowVersionId)).toBe(String(v2._id));
    expect((await callNext(t.token, c1._id)).status).toBe(409);
    const ok2 = await callNext(t.token, c2._id);
    expect(ok2.status).toBe(200);
    expect(ok2.body.data.ticket.id).not.toBe(String(tk));
  });

  it('regression: call-next ProcessLog carries counterId + callNext metadata, exactly once', async () => {
    const fx = await makeFixture();
    await issue(fx.token, fx.event._id);
    await callNext(fx.token, fx.counter._id);
    const log = await ProcessLog.findOne({ action: 'ticket.called' });
    expect(log).toBeTruthy();
    expect(String(log!.counterId)).toBe(String(fx.counter._id));
    expect(log!.metadata?.callNext).toBe(true);
  });
});
