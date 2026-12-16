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
import { Counter } from '../src/models/counter.model.js';
import { Ticket } from '../src/models/ticket.model.js';
import { ProcessLog } from '../src/models/processLog.model.js';
import { IdempotencyRecord } from '../src/models/idempotencyRecord.model.js';
import { Sequence } from '../src/models/sequence.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeTenant() {
  seq += 1;
  const user = await User.create({
    name: `User ${seq}`, email: `idem${seq}@example.com`, passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `Org ${seq}`, slug: `idem-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { user, org, token };
}

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const step = (key: string, position: number, counterIds: Types.ObjectId[]): IWorkflowStep => ({
  key, name: key.toUpperCase(), position, estimatedDurationSec: 60, enabled: true, counterIds,
});

async function makeFixture() {
  const t = await makeTenant();
  const event = await Event.create({
    organizationId: t.org._id, name: `E${seq}`, tokenPrefix: 'TKT', status: 'active',
  });
  const workflow = await Workflow.create({
    organizationId: t.org._id, eventId: event._id, name: `W${seq}`, status: 'active',
  });
  const counter = await Counter.create({
    organizationId: t.org._id, eventId: event._id, name: 'C1', code: `C${seq}`,
    status: 'active', stepKeys: ['a', 'b'],
  });
  const version = await WorkflowVersion.create({
    organizationId: t.org._id, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
    steps: [step('a', 0, [counter._id]), step('b', 1, [counter._id])],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  return { ...t, event, workflow, version, counter };
}

const issue = (t: string, e: Types.ObjectId, body: object = {}, headers: Record<string, string> = {}) =>
  request(app).post(`/api/v1/events/${e}/tickets`).set(auth(t)).set(headers).send(body);
const callNext = (t: string, c: Types.ObjectId, key?: string) =>
  request(app).post(`/api/v1/counters/${c}/call-next`).set(auth(t))
    .set(key ? { 'Idempotency-Key': key } : {}).send({});
const serve = (t: string, tk: Types.ObjectId, key?: string) =>
  request(app).post(`/api/v1/tickets/${tk}/serve`).set(auth(t))
    .set(key ? { 'Idempotency-Key': key } : {}).send({});
const recall = (t: string, tk: Types.ObjectId, key?: string) =>
  request(app).post(`/api/v1/tickets/${tk}/recall`).set(auth(t))
    .set(key ? { 'Idempotency-Key': key } : {}).send({});
const complete = (t: string, tk: Types.ObjectId, key?: string) =>
  request(app).post(`/api/v1/tickets/${tk}/complete`).set(auth(t))
    .set(key ? { 'Idempotency-Key': key } : {}).send({});

describe('idempotency (UNQU-412)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  // ---------- issuance: body idempotencyKey ----------
  it('issuance: same key+payload replays same ticket; sequence NOT re-incremented', async () => {
    const fx = await makeFixture();
    const body = { idempotencyKey: 'issue-k1', customerRef: 'cust-1' };
    const r1 = await issue(fx.token, fx.event._id, body);
    const r2 = await issue(fx.token, fx.event._id, body);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r2.body.data.ticket.id).toBe(r1.body.data.ticket.id);
    expect(await Ticket.countDocuments({ eventId: fx.event._id })).toBe(1);
    expect((await Sequence.findById(`event:${fx.event._id}:token`))?.value).toBe(1);
    expect(await ProcessLog.countDocuments({ action: 'ticket.issue' })).toBe(1);
  });

  it('issuance: same key + different customerRef → 409 IDEMPOTENCY_CONFLICT, no new ticket', async () => {
    const fx = await makeFixture();
    await issue(fx.token, fx.event._id, { idempotencyKey: 'k', customerRef: 'a' });
    const res = await issue(fx.token, fx.event._id, { idempotencyKey: 'k', customerRef: 'b' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(await Ticket.countDocuments({ eventId: fx.event._id })).toBe(1);
  });

  it('issuance: 5 concurrent same-key requests → exactly 1 ticket', async () => {
    const fx = await makeFixture();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => issue(fx.token, fx.event._id, { idempotencyKey: 'race' })),
    );
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(new Set(results.map((r) => r.body.data.ticket.id)).size).toBe(1);
    expect(await Ticket.countDocuments({ eventId: fx.event._id })).toBe(1);
  });

  it('issuance: failed txn leaves no residue — same key retries cleanly', async () => {
    const fx = await makeFixture();
    const spy = vi.spyOn(ProcessLog, 'create').mockRejectedValueOnce(new Error('forced'));
    const bad = await issue(fx.token, fx.event._id, { idempotencyKey: 'retry-k' });
    spy.mockRestore();
    expect(bad.status).toBe(500);
    const good = await issue(fx.token, fx.event._id, { idempotencyKey: 'retry-k' });
    expect(good.status).toBe(201);
    expect(await Ticket.countDocuments({ eventId: fx.event._id })).toBe(1);
  });

  // ---------- call-next: Idempotency-Key header ----------
  it('call-next: retry with same key replays SAME claim — does not take next ticket', async () => {
    const fx = await makeFixture();
    await issue(fx.token, fx.event._id);
    await issue(fx.token, fx.event._id);

    const r1 = await callNext(fx.token, fx.counter._id, 'cn-k1');
    const r2 = await callNext(fx.token, fx.counter._id, 'cn-k1');
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r2.body.data.ticket.id).toBe(r1.body.data.ticket.id);
    expect(r2.body.data.ticket.token).toBe('TKT-1');
    // only ONE ticket claimed despite two requests
    expect(await Ticket.countDocuments({ eventId: fx.event._id, status: 'CALLED' })).toBe(1);
    expect(await ProcessLog.countDocuments({ action: 'ticket.called' })).toBe(1);
    expect(await IdempotencyRecord.countDocuments({ operation: 'counter.call-next' })).toBe(1);

    // different key → genuinely new operation → claims TKT-2
    const r3 = await callNext(fx.token, fx.counter._id, 'cn-k2');
    expect(r3.body.data.ticket.token).toBe('TKT-2');
  });

  it('call-next: 4 concurrent identical-key requests → all replay TKT-1, one claim', async () => {
    const fx = await makeFixture();
    await issue(fx.token, fx.event._id);
    await issue(fx.token, fx.event._id);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => callNext(fx.token, fx.counter._id, 'conc-k')),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(new Set(results.map((r) => r.body.data.ticket.id)).size).toBe(1);
    expect(await Ticket.countDocuments({ eventId: fx.event._id, status: 'CALLED' })).toBe(1);
    expect(await ProcessLog.countDocuments({ action: 'ticket.called' })).toBe(1);
  });

  it('call-next: invalid key format → 400; missing key → normal execution', async () => {
    const fx = await makeFixture();
    await issue(fx.token, fx.event._id);
    const bad = await callNext(fx.token, fx.counter._id, 'bad key with spaces');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_IDEMPOTENCY_KEY');
    const ok = await callNext(fx.token, fx.counter._id);
    expect(ok.status).toBe(200);
  });

  // ---------- ticket ops ----------
  it('complete: retry with same key replays advance result (no INVALID_TRANSITION, no double-advance)', async () => {
    const fx = await makeFixture();
    const issued = await issue(fx.token, fx.event._id);
    const tk = new Types.ObjectId(issued.body.data.ticket.id);
    await callNext(fx.token, fx.counter._id);
    await serve(fx.token, tk);

    const r1 = await complete(fx.token, tk, 'done-k1');
    expect(r1.status).toBe(200);
    expect(r1.body.data.ticket.status).toBe('WAITING'); // advanced a→b
    const r2 = await complete(fx.token, tk, 'done-k1');
    expect(r2.status).toBe(200); // replay, NOT 409
    expect(r2.body.data.ticket.id).toBe(r1.body.data.ticket.id);
    expect(r2.body.data.ticket.currentStepKey).toBe('b');
    // exactly one advance happened
    expect(await ProcessLog.countDocuments({ ticketId: tk, action: 'ticket.waiting' })).toBe(1);
    // drive to SERVING@b, then new-key complete → DONE (b is last step)
    await callNext(fx.token, fx.counter._id);
    await serve(fx.token, tk);
    const r3 = await complete(fx.token, tk, 'done-k2');
    expect(r3.body.data.ticket.status).toBe('DONE');
  });

  it('serve/recall: same-key replay returns identical result, single log each', async () => {
    const fx = await makeFixture();
    const issued = await issue(fx.token, fx.event._id);
    const tk = new Types.ObjectId(issued.body.data.ticket.id);
    await callNext(fx.token, fx.counter._id);

    const s1 = await serve(fx.token, tk, 'serve-k');
    const s2 = await serve(fx.token, tk, 'serve-k');
    expect(s2.body.data.ticket.id).toBe(s1.body.data.ticket.id);
    expect(s2.body.data.ticket.status).toBe('SERVING');
    expect(await ProcessLog.countDocuments({ ticketId: tk, action: 'ticket.serving' })).toBe(1);

    // recall needs CALLED — drive back via... SERVING can't recall; use second ticket
    const issued2 = await issue(fx.token, fx.event._id);
    const tk2 = new Types.ObjectId(issued2.body.data.ticket.id);
    await callNext(fx.token, fx.counter._id);
    const r1 = await recall(fx.token, tk2, 'recall-k');
    const r2 = await recall(fx.token, tk2, 'recall-k');
    expect(r2.body.data.ticket.status).toBe('WAITING');
    expect(await ProcessLog.countDocuments({ ticketId: tk2, action: 'ticket.waiting' })).toBe(1);
    void r1;
  });

  it('tenant isolation: same key across tenants → independent operations', async () => {
    const a = await makeFixture();
    const b = await makeFixture();
    await issue(a.token, a.event._id);
    await issue(b.token, b.event._id);
    const ra = await callNext(a.token, a.counter._id, 'shared-key');
    const rb = await callNext(b.token, b.counter._id, 'shared-key');
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(200);
    expect(ra.body.data.ticket.id).not.toBe(rb.body.data.ticket.id);
    expect(await IdempotencyRecord.countDocuments({ key: 'shared-key' })).toBe(2);
  });

  it('same key on different counters → independent scopes (both execute)', async () => {
    const fx = await makeFixture();
    const counter2 = await Counter.create({
      organizationId: fx.org._id, eventId: fx.event._id, name: 'C2', code: `C2-${seq}`,
      status: 'active', stepKeys: ['a', 'b'],
    });
    await WorkflowVersion.updateOne(
      { _id: fx.version._id },
      { $set: { 'steps.0.counterIds': [fx.counter._id, counter2._id], 'steps.1.counterIds': [fx.counter._id, counter2._id] } },
    );
    await issue(fx.token, fx.event._id);
    await issue(fx.token, fx.event._id);
    const r1 = await callNext(fx.token, fx.counter._id, 'same-key');
    const r2 = await callNext(fx.token, counter2._id, 'same-key');
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r1.body.data.ticket.id).not.toBe(r2.body.data.ticket.id); // different counters → different tickets
  });
});
