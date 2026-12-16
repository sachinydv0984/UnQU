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
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeTenant() {
  seq += 1;
  const user = await User.create({
    name: `User ${seq}`, email: `qc${seq}@example.com`, passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `Org ${seq}`, slug: `qc-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { user, org, token };
}

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const step = (key: string, position: number, counterIds: Types.ObjectId[]): IWorkflowStep => ({
  key, name: key.toUpperCase(), position, estimatedDurationSec: 60, enabled: true, counterIds,
});

/** Event + workflow (steps a,b) + `n` counters ALL eligible for both steps. */
async function makeContendedFixture(counterCount = 2) {
  const t = await makeTenant();
  const event = await Event.create({
    organizationId: t.org._id, name: `E${seq}`, tokenPrefix: 'TKT', status: 'active',
  });
  const workflow = await Workflow.create({
    organizationId: t.org._id, eventId: event._id, name: `W${seq}`, status: 'active',
  });
  const counters = await Promise.all(
    Array.from({ length: counterCount }, (_, i) =>
      Counter.create({
        organizationId: t.org._id, eventId: event._id, name: `C${i}`, code: `C${i}-${seq}`,
        status: 'active', stepKeys: ['a', 'b'],
      }),
    ),
  );
  const cids = counters.map((c) => c._id);
  const version = await WorkflowVersion.create({
    organizationId: t.org._id, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
    steps: [step('a', 0, cids), step('b', 1, cids)],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  return { ...t, event, workflow, version, counters };
}

const post = (t: string, path: string) => request(app).post(path).set(auth(t)).send({});
const issue = (t: string, e: Types.ObjectId) => post(t, `/api/v1/events/${e}/tickets`);
const callNext = (t: string, c: Types.ObjectId) => post(t, `/api/v1/counters/${c}/call-next`);
const serve = (t: string, tk: Types.ObjectId | string) => post(t, `/api/v1/tickets/${tk}/serve`);
const recall = (t: string, tk: Types.ObjectId | string) => post(t, `/api/v1/tickets/${tk}/recall`);
const complete = (t: string, tk: Types.ObjectId | string) => post(t, `/api/v1/tickets/${tk}/complete`);

describe('queue concurrency stress (UNQU-411)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('A. 10 parallel call-next across 2 counters sharing step eligibility, 6 tickets → exactly 6 distinct claims, 4 QUEUE_EMPTY, 6 logs', async () => {
    const fx = await makeContendedFixture(2);
    for (let i = 0; i < 6; i++) await issue(fx.token, fx.event._id);

    const calls = [
      ...Array.from({ length: 5 }, () => callNext(fx.token, fx.counters[0]._id)),
      ...Array.from({ length: 5 }, () => callNext(fx.token, fx.counters[1]._id)),
    ];
    const results = await Promise.all(calls);
    const ok = results.filter((r) => r.status === 200);
    const empty = results.filter((r) => r.status === 409);
    expect(ok).toHaveLength(6);
    expect(empty).toHaveLength(4);
    expect(empty.every((r) => r.body.error.code === 'QUEUE_EMPTY')).toBe(true);

    const tokens = ok.map((r) => r.body.data.ticket.token);
    expect(new Set(tokens).size).toBe(6); // no ticket claimed twice
    expect([...tokens].sort()).toEqual(['TKT-1', 'TKT-2', 'TKT-3', 'TKT-4', 'TKT-5', 'TKT-6']);

    const tickets = await Ticket.find({ eventId: fx.event._id });
    expect(tickets.every((t) => t.status === 'CALLED')).toBe(true);
    expect(await ProcessLog.countDocuments({ action: 'ticket.called' })).toBe(6);
  });

  it('B. serve vs recall race on same CALLED ticket → exactly one wins, final state valid, one log', async () => {
    const fx = await makeContendedFixture(1);
    await issue(fx.token, fx.event._id);
    await callNext(fx.token, fx.counters[0]._id); // → CALLED
    const tk = (await Ticket.findOne({ eventId: fx.event._id }))!;

    const results = await Promise.all([serve(fx.token, tk._id), recall(fx.token, tk._id)]);
    const ok = results.filter((r) => r.status === 200);
    const bad = results.filter((r) => r.status === 409);
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);

    const final = await Ticket.findById(tk._id);
    expect(['SERVING', 'WAITING']).toContain(final?.status);
    // whichever won, exactly one transition log beyond issue+called
    const transLogs = await ProcessLog.find({
      ticketId: tk._id,
      action: { $in: ['ticket.serving', 'ticket.waiting'] },
    });
    expect(transLogs).toHaveLength(1);
  });

  it('C. complete vs serve race on SERVING ticket → one wins; DONE/WAITING coherent', async () => {
    const fx = await makeContendedFixture(1);
    await issue(fx.token, fx.event._id);
    await callNext(fx.token, fx.counters[0]._id);
    const tk = (await Ticket.findOne({ eventId: fx.event._id }))!;
    await serve(fx.token, tk._id); // → SERVING at step a

    const results = await Promise.all([complete(fx.token, tk._id), serve(fx.token, tk._id)]);
    const ok = results.filter((r) => r.status === 200);
    expect(ok).toHaveLength(1); // complete→WAITING@b OR serve fails (already SERVING)
    const final = await Ticket.findById(tk._id);
    expect(final?.status === 'WAITING' || final?.status === 'SERVING').toBe(true);
    if (final?.status === 'WAITING') expect(final.currentStepKey).toBe('b');
  });

  it('D. terminal integrity: DONE ticket rejects all concurrent ops; stays DONE, zero new logs', async () => {
    const fx = await makeContendedFixture(1);
    await issue(fx.token, fx.event._id);
    const tk = (await Ticket.findOne({ eventId: fx.event._id }))!;
    // drive to DONE via service calls
    await callNext(fx.token, fx.counters[0]._id);
    await serve(fx.token, tk._id);
    await complete(fx.token, tk._id); // step a → WAITING@b
    await callNext(fx.token, fx.counters[0]._id);
    await serve(fx.token, tk._id);
    await complete(fx.token, tk._id); // step b → DONE

    const logsBefore = await ProcessLog.countDocuments({ ticketId: tk._id });
    const results = await Promise.all([
      serve(fx.token, tk._id), recall(fx.token, tk._id), complete(fx.token, tk._id),
    ]);
    expect(results.every((r) => r.status === 409)).toBe(true);
    const final = await Ticket.findById(tk._id);
    expect(final?.status).toBe('DONE');
    expect(await ProcessLog.countDocuments({ ticketId: tk._id })).toBe(logsBefore);
  });

  it('E. independent tickets: parallel serve on 3 CALLED tickets all succeed', async () => {
    const fx = await makeContendedFixture(1);
    for (let i = 0; i < 3; i++) await issue(fx.token, fx.event._id);
    // claim all 3 via sequential call-next (FIFO)
    for (let i = 0; i < 3; i++) await callNext(fx.token, fx.counters[0]._id);
    const tickets = await Ticket.find({ eventId: fx.event._id });
    const results = await Promise.all(tickets.map((t) => serve(fx.token, t._id)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect((await Ticket.find({ eventId: fx.event._id, status: 'SERVING' })).length).toBe(3);
  });

  it('F. publish vs complete race: ticket on v1 completes by v1 steps despite concurrent v2 publish', async () => {
    const fx = await makeContendedFixture(1);
    await issue(fx.token, fx.event._id);
    await callNext(fx.token, fx.counters[0]._id);
    const tk = (await Ticket.findOne({ eventId: fx.event._id }))!;
    await serve(fx.token, tk._id);

    const v2 = await WorkflowVersion.create({
      organizationId: fx.org._id, workflowId: fx.workflow._id, versionNumber: 2,
      status: 'PUBLISHED',
      steps: [step('z', 0, [fx.counters[0]._id])],
      publishedAt: new Date(),
    });
    const [completeRes, activateRes] = await Promise.all([
      complete(fx.token, tk._id),
      request(app).post(`/api/v1/workflows/${fx.workflow._id}/activate`).set(auth(fx.token)).send({ versionId: String(v2._id) }),
    ]);
    expect(completeRes.status).toBe(200);
    // advance followed v1's step 'b', never v2's 'z'
    const final = await Ticket.findById(tk._id);
    expect(final?.status).toBe('WAITING');
    expect(final?.currentStepKey).toBe('b');
    expect(String(final?.workflowVersionId)).toBe(String(fx.version._id));
    void activateRes;
  });

  it('G. failure injection at Ticket write → abort leaves ticket unchanged, no log, retry succeeds', async () => {
    const fx = await makeContendedFixture(1);
    await issue(fx.token, fx.event._id);
    await callNext(fx.token, fx.counters[0]._id);
    const tk = (await Ticket.findOne({ eventId: fx.event._id }))!;

    const spy = vi.spyOn(Ticket, 'findOneAndUpdate').mockRejectedValueOnce(new Error('forced write failure'));
    const res = await serve(fx.token, tk._id);
    spy.mockRestore();
    expect(res.status).toBe(500);
    const after = await Ticket.findById(tk._id);
    expect(after?.status).toBe('CALLED'); // unchanged
    expect(await ProcessLog.countDocuments({ ticketId: tk._id, action: 'ticket.serving' })).toBe(0);
    expect((await serve(fx.token, tk._id)).status).toBe(200); // clean retry
  });

  it('H. mixed-op storm: 8 parallel mixed ops across 4 CALLED tickets → coherent final states, no dup logs', async () => {
    const fx = await makeContendedFixture(1);
    for (let i = 0; i < 4; i++) await issue(fx.token, fx.event._id);
    for (let i = 0; i < 4; i++) await callNext(fx.token, fx.counters[0]._id);
    const tickets = await Ticket.find({ eventId: fx.event._id });

    // 2 ops per ticket: serve + recall (one must win each)
    const ops = tickets.flatMap((t) => [serve(fx.token, t._id), recall(fx.token, t._id)]);
    const results = await Promise.all(ops);
    const ok = results.filter((r) => r.status === 200);
    const bad = results.filter((r) => r.status === 409);
    expect(ok).toHaveLength(4);
    expect(bad).toHaveLength(4);

    const finals = await Ticket.find({ eventId: fx.event._id });
    expect(finals.every((t) => ['SERVING', 'WAITING'].includes(t.status))).toBe(true);
    // each ticket has exactly one of serving/waiting transition logs
    for (const t of finals) {
      const n = await ProcessLog.countDocuments({
        ticketId: t._id,
        action: { $in: ['ticket.serving', 'ticket.waiting'] },
      });
      expect(n).toBe(1);
    }
  });
});
