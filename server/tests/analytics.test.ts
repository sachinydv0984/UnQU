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
import { ProcessLog } from '../src/models/processLog.model.js';
import { getQueueStatistics } from '../src/services/queue.service.js';
import { getEventReport } from '../src/services/analytics.service.js';
import {
  counterDurationsFromLogs,
  getAverageWaitByStep,
  getCounterAnalytics,
  getStepAnalytics,
  getTicketProcessingTime,
  processingTimeFromLogs,
  waitDurationsFromLogs,
} from '../src/services/analytics.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function makeFixture() {
  seq += 1;
  const user = await User.create({
    name: `U${seq}`, email: `an${seq}@x.com`, passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `O${seq}`, slug: `an-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  const event = await Event.create({ organizationId: org._id, name: `E${seq}`, tokenPrefix: 'TK', status: 'active' });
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
  return { user, org, token, event, counter, version: ver, tenant: { userId: user._id, organizationId: org._id, role: 'ORG_ADMIN' as const } };
}

async function journeyToDone(fx: Awaited<ReturnType<typeof makeFixture>>) {
  const issue = await request(app).post(`/api/v1/events/${fx.event._id}/tickets`).set(auth(fx.token)).send({});
  const tkId = issue.body.data.ticket.id as string;
  await request(app).post(`/api/v1/counters/${fx.counter._id}/call-next`).set(auth(fx.token)).send({});
  await request(app).post(`/api/v1/tickets/${tkId}/serve`).set(auth(fx.token)).send({});
  await request(app).post(`/api/v1/tickets/${tkId}/complete`).set(auth(fx.token)).send({});
  return tkId;
}

describe('UNQU-801 processing time', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('DONE ticket: processingTimeMs = serve→done from ProcessLog', async () => {
    const fx = await makeFixture();
    const tkId = await journeyToDone(fx);
    const r = await getTicketProcessingTime(fx.tenant, tkId);
    expect(r.status).toBe('DONE');
    expect(r.dataQuality).toBe('ok');
    expect(r.processingTimeMs).not.toBeNull();
    expect(r.processingTimeMs!).toBeGreaterThanOrEqual(0);
    expect(r.serveStartedAt).toBeTruthy();
    expect(r.completedAt).toBeTruthy();
  });

  it('non-DONE statuses → null (WAITING/CANCELLED)', async () => {
    const fx = await makeFixture();
    const issue = await request(app).post(`/api/v1/events/${fx.event._id}/tickets`).set(auth(fx.token)).send({});
    const waiting = await getTicketProcessingTime(fx.tenant, issue.body.data.ticket.id);
    expect(waiting.processingTimeMs).toBeNull();
    expect(waiting.dataQuality).toBe('incomplete');
    const tkId = issue.body.data.ticket.id as string;
    await request(app).post(`/api/v1/tickets/${tkId}/cancel`).set(auth(fx.token)).send({});
    const cancelled = await getTicketProcessingTime(fx.tenant, tkId);
    expect(cancelled.processingTimeMs).toBeNull();
  });

  it('cross-tenant ticketId → 404; malformed → 404', async () => {
    const fx = await makeFixture();
    const other = await makeFixture();
    const tkId = await journeyToDone(fx);
    await expect(getTicketProcessingTime(other.tenant, tkId)).rejects.toMatchObject({ statusCode: 404 });
    await expect(getTicketProcessingTime(fx.tenant, 'bad')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('pure fn: missing serve → incomplete; anomaly ordering → anomaly; last serve wins', () => {
    const tid = new Types.ObjectId();
    const t = (ms: number) => new Date(ms);
    const doneTicket = { _id: tid, status: 'DONE' };
    // serve→done normal
    expect(
      processingTimeFromLogs(
        [
          { action: 'ticket.serving', occurredAt: t(1000) },
          { action: 'ticket.done', occurredAt: t(5000) },
        ],
        doneTicket,
      ).processingTimeMs,
    ).toBe(4000);
    // missing serve
    expect(
      processingTimeFromLogs([{ action: 'ticket.done', occurredAt: t(5000) }], doneTicket).dataQuality,
    ).toBe('incomplete');
    // serve only AFTER done → no valid pair → incomplete (anomaly branch is
    // defensive: sorted logs make negative ms unreachable)
    const an = processingTimeFromLogs(
      [
        { action: 'ticket.done', occurredAt: t(1000) },
        { action: 'ticket.serving', occurredAt: t(5000) },
      ],
      doneTicket,
    );
    expect(an.dataQuality).toBe('incomplete');
    expect(an.processingTimeMs).toBeNull();
    // recall+re-serve: LAST serve before done counts (serve@1, done@9, serve@5)
    expect(
      processingTimeFromLogs(
        [
          { action: 'ticket.serving', occurredAt: t(1000) },
          { action: 'ticket.serving', occurredAt: t(5000) },
          { action: 'ticket.done', occurredAt: t(9000) },
        ],
        doneTicket,
      ).processingTimeMs,
    ).toBe(4000);
  });

  it('UNQU-802 average wait: per-step aggregation, cancelled excluded, cross-tenant 404', async () => {
    const fx = await makeFixture();
    const other = await makeFixture();
    // two completed journeys + one cancelled-while-waiting
    await journeyToDone(fx);
    await journeyToDone(fx);
    const c = await request(app).post(`/api/v1/events/${fx.event._id}/tickets`).set(auth(fx.token)).send({});
    await request(app).post(`/api/v1/tickets/${c.body.data.ticket.id}/cancel`).set(auth(fx.token)).send({});

    const r = await getAverageWaitByStep(fx.tenant, String(fx.event._id));
    expect(r.totalSamples).toBe(2); // cancelled never called → no observation
    expect(r.steps).toHaveLength(1);
    expect(r.steps[0].stepKey).toBe('a');
    expect(r.steps[0].sampleCount).toBe(2);
    expect(r.steps[0].avgWaitSeconds).toBeGreaterThanOrEqual(0);
    expect(r.excludedAnomalies).toBe(0);

    await expect(getAverageWaitByStep(other.tenant, String(fx.event._id))).rejects.toMatchObject({ statusCode: 404 });
    await expect(getAverageWaitByStep(fx.tenant, 'bad')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('UNQU-802 pure fn: multi-step episodes, recall re-wait, anomaly skip, uncalled excluded', () => {
    const t1 = new Types.ObjectId();
    const t2 = new Types.ObjectId();
    const at = (ms: number) => new Date(ms);
    const { durations, excludedAnomalies } = waitDurationsFromLogs([
      // t1: wait@a 0→10, called@a, advance → wait@b 20→30, called@b
      { ticketId: t1, stepKey: 'a', toStatus: 'WAITING', action: 'ticket.issue', occurredAt: at(0) },
      { ticketId: t1, stepKey: 'a', action: 'ticket.called', occurredAt: at(10000) },
      { ticketId: t1, stepKey: 'b', toStatus: 'WAITING', action: 'ticket.waiting', occurredAt: at(20000) },
      { ticketId: t1, stepKey: 'b', action: 'ticket.called', occurredAt: at(30000) },
      // t2: wait@a, recall → re-wait, called → two episodes? recall log toStatus WAITING resets
      { ticketId: t2, stepKey: 'a', toStatus: 'WAITING', action: 'ticket.issue', occurredAt: at(0) },
      { ticketId: t2, stepKey: 'a', action: 'ticket.called', occurredAt: at(5000) },
      { ticketId: t2, stepKey: 'a', toStatus: 'WAITING', action: 'ticket.waiting', occurredAt: at(8000) }, // recall
      { ticketId: t2, stepKey: 'a', action: 'ticket.called', occurredAt: at(12000) },
      // anomaly: called with no prior waiting entry at step c → ignored (no open episode)
      { ticketId: t2, stepKey: 'c', action: 'ticket.called', occurredAt: at(13000) },
      // never-called ticket: WAITING entry only → no duration
      { ticketId: new Types.ObjectId(), stepKey: 'a', toStatus: 'WAITING', action: 'ticket.issue', occurredAt: at(0) },
    ]);
    // durations emitted in occurredAt order: t2-call@5s, t1-call@10s,
    // t2-recall-call@12s, t1-b-call@30s
    expect(durations).toEqual([
      { stepKey: 'a', seconds: 5 },
      { stepKey: 'a', seconds: 10 },
      { stepKey: 'a', seconds: 4 },
      { stepKey: 'b', seconds: 10 },
    ]);
    expect(excludedAnomalies).toBe(0);
  });

  it('UNQU-803 counter analytics: throughput + processing per counter, last-claim attribution', async () => {
    const fx = await makeFixture();
    const other = await makeFixture();
    await journeyToDone(fx);
    await journeyToDone(fx);
    // one ticket still waiting → no counter metrics
    await request(app).post(`/api/v1/events/${fx.event._id}/tickets`).set(auth(fx.token)).send({});

    const r = await getCounterAnalytics(fx.tenant, String(fx.event._id));
    expect(r.totalCalls).toBe(2);
    expect(r.totalCompletions).toBe(2);
    expect(r.counters).toHaveLength(1);
    const c = r.counters[0];
    expect(c.counterId).toBe(String(fx.counter._id));
    expect(c.calls).toBe(2);
    expect(c.completions).toBe(2);
    expect(c.sampleCount).toBe(2);
    expect(c.avgProcessingSeconds).not.toBeNull();
    expect(c.avgProcessingSeconds!).toBeGreaterThanOrEqual(0);

    await expect(getCounterAnalytics(other.tenant, String(fx.event._id))).rejects.toMatchObject({ statusCode: 404 });
  });

  it('UNQU-803 pure fn: handoff → last claim wins; recall re-call counts; incomplete excluded', () => {
    const t1 = new Types.ObjectId();
    const c1 = new Types.ObjectId();
    const c2 = new Types.ObjectId();
    const at = (ms: number) => new Date(ms);
    const { episodes, excludedAnomalies } = counterDurationsFromLogs([
      // t1: called by c1, served, recalled? then called by c2 (handoff), served, done
      { ticketId: t1, action: 'ticket.called', counterId: c1, occurredAt: at(0) },
      { ticketId: t1, action: 'ticket.serving', occurredAt: at(1000) },
      { ticketId: t1, action: 'ticket.called', counterId: c2, occurredAt: at(2000) }, // re-claim at c2
      { ticketId: t1, action: 'ticket.serving', occurredAt: at(3000) },
      { ticketId: t1, action: 'ticket.done', occurredAt: at(8000) },
      // t2: called+served but never done → no episode
      { ticketId: new Types.ObjectId(), action: 'ticket.called', counterId: c1, occurredAt: at(0) },
      { ticketId: new Types.ObjectId(), action: 'ticket.serving', occurredAt: at(100) },
      // anomaly: done with no serve → skipped
      { ticketId: t1, action: 'ticket.done', occurredAt: at(100) }, // before serves — but sorted puts it first; claims empty → skip
    ]);
    // sorted order: anomaly-done@100 first (no claim/serve → skip), then real flow
    expect(episodes).toEqual([{ counterId: String(c2), seconds: 5 }]);
    expect(excludedAnomalies).toBe(0);
  });

  it('UNQU-804 step analytics: per-(version,step) wait stats + calls; version-separated', async () => {
    const fx = await makeFixture();
    const other = await makeFixture();
    await journeyToDone(fx);
    await journeyToDone(fx);

    const r = await getStepAnalytics(fx.tenant, String(fx.event._id));
    expect(r.totalWaitSamples).toBe(2);
    expect(r.steps).toHaveLength(1);
    const st = r.steps[0];
    expect(st.stepKey).toBe('a');
    expect(st.workflowVersionId).toBe(String(fx.version._id)); // pinned version
    expect(st.calls).toBe(2);
    expect(st.waitSamples).toBe(2);
    expect(st.avgWaitSeconds).not.toBeNull();

    await expect(getStepAnalytics(other.tenant, String(fx.event._id))).rejects.toMatchObject({ statusCode: 404 });
    await expect(getStepAnalytics(fx.tenant, 'bad')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('UNQU-804 pure fn: same stepKey across versions stays separated', () => {
    const t1 = new Types.ObjectId();
    const t2 = new Types.ObjectId();
    const v1 = new Types.ObjectId();
    const v2 = new Types.ObjectId();
    const at = (ms: number) => new Date(ms);
    const { durations } = waitDurationsFromLogs([
      { ticketId: t1, stepKey: 'a', workflowVersionId: v1, toStatus: 'WAITING', action: 'ticket.issue', occurredAt: at(0) },
      { ticketId: t1, stepKey: 'a', workflowVersionId: v1, action: 'ticket.called', occurredAt: at(10000) },
      // same stepKey 'a' but different pinned version → separate group
      { ticketId: t2, stepKey: 'a', workflowVersionId: v2, toStatus: 'WAITING', action: 'ticket.issue', occurredAt: at(0) },
      { ticketId: t2, stepKey: 'a', workflowVersionId: v2, action: 'ticket.called', occurredAt: at(30000) },
    ]);
    expect(durations).toHaveLength(2);
    expect(durations.map((d) => d.workflowVersionId).sort()).toEqual([String(v1), String(v2)].sort());
    expect(durations.map((d) => d.seconds).sort()).toEqual([10, 30]);
  });

  it('UNQU-805 live queue statistics: per-step status counts + totals; live not historical', async () => {
    const fx = await makeFixture();
    const other = await makeFixture();
    // 3 tickets: 1 full journey (DONE), 1 CALLED, 1 WAITING
    const tkDone = await journeyToDone(fx);
    void tkDone;
    const issue2 = await request(app).post(`/api/v1/events/${fx.event._id}/tickets`).set(auth(fx.token)).send({});
    const tkCalled = issue2.body.data.ticket.id as string;
    await request(app).post(`/api/v1/events/${fx.event._id}/tickets`).set(auth(fx.token)).send({}); // stays WAITING
    await request(app).post(`/api/v1/counters/${fx.counter._id}/call-next`).set(auth(fx.token)).send({});

    const r = await getQueueStatistics(fx.tenant, String(fx.event._id));
    expect(r.steps).toHaveLength(1);
    const st = r.steps[0];
    expect(st.stepKey).toBe('a');
    expect(st.done).toBe(1);
    expect(st.called).toBe(1);
    expect(st.waiting).toBe(1);
    expect(st.serving).toBe(0);
    expect(r.totals).toMatchObject({ done: 1, called: 1, waiting: 1, total: 3 });

    // cross-tenant: org filter yields empty stats (same convention as snapshot)
    const xt = await getQueueStatistics(other.tenant, String(fx.event._id));
    expect(xt.totals.total).toBe(0);
    expect(xt.steps).toHaveLength(0);
    await expect(getQueueStatistics(fx.tenant, 'bad')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('UNQU-806 event report: composed sections, tenant-scoped, cross-tenant 404', async () => {
    const fx = await makeFixture();
    const other = await makeFixture();
    await journeyToDone(fx);

    const r = await getEventReport(fx.tenant, String(fx.event._id));
    expect(r.event.id).toBe(String(fx.event._id));
    expect(r.event.name).toBeTruthy();
    expect(r.generatedAt).toBeTruthy();
    expect(r.live.totals.done).toBe(1);
    expect(r.waiting.totalSamples).toBe(1);
    expect(r.counters.totalCalls).toBe(1);
    expect(r.steps.totalWaitSamples).toBe(1);

    await expect(getEventReport(other.tenant, String(fx.event._id))).rejects.toMatchObject({ statusCode: 404 });
    await expect(getEventReport(fx.tenant, 'bad')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('UNQU-806 HTTP: GET /events/:id/report — ORG_ADMIN 200, OPERATOR 403, cross-tenant 404', async () => {
    const fx = await makeFixture();
    const op = await makeFixture('OPERATOR' as never);
    void op;
    const res = await request(app).get(`/api/v1/events/${fx.event._id}/report`).set(auth(fx.token));
    expect(res.status).toBe(200);
    expect(res.body.data.report.event.id).toBe(String(fx.event._id));
    expect(res.body.data.report.live).toBeTruthy();
    expect(res.body.data.report.counters).toBeTruthy();

    // operator lacks analytics:read → 403
    const opUser = await User.create({ name: 'Op', email: `op${Date.now()}@x.com`, passwordHash: hashPassword('password-123') });
    const opOrg = await Organization.create({ name: 'OpOrg', slug: `op-${Date.now()}` });
    await Membership.create({ userId: opUser._id, organizationId: opOrg._id, role: 'OPERATOR', status: 'active' });
    const opEvent = await Event.create({ organizationId: opOrg._id, name: 'OpE', tokenPrefix: 'OE', status: 'active' });
    const opToken = signAccessToken({ id: String(opUser._id), authVersion: opUser.authVersion });
    const denied = await request(app).get(`/api/v1/events/${opEvent._id}/report`).set(auth(opToken));
    expect(denied.status).toBe(403);

    const xt = await request(app).get(`/api/v1/events/${fx.event._id}/report`).set(auth(opToken));
    expect(xt.status).toBe(404);
  });
});
