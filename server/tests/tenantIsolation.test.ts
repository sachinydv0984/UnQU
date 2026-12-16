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
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

/**
 * UNQU-907 — consolidated tenant-isolation matrix.
 * Two fully-seeded tenants (A/B); every assertion uses real middleware,
 * routes, services and Mongo — no mocked authorization.
 */

let app: Express;
let seq = 0;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

interface Tenant {
  user: { _id: Types.ObjectId };
  org: { _id: Types.ObjectId };
  token: string;
  event: { _id: Types.ObjectId; tokenPrefix: string };
  counter: { _id: Types.ObjectId };
  workflow: { _id: Types.ObjectId };
  version: { _id: Types.ObjectId }; // PUBLISHED v1
  draftVersion: { _id: Types.ObjectId }; // DRAFT v2
}

async function makeTenant(): Promise<Tenant> {
  seq += 1;
  const suffix = new Types.ObjectId().toHexString().slice(-6);
  const user = await User.create({
    name: `TI${seq}`, email: `ti${seq}@x.com`, passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({ name: `TI O${seq}`, slug: `ti-${seq}-${suffix}` });
  await Membership.create({ userId: user._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  const event = await Event.create({
    organizationId: org._id, name: `TI E${seq}`, tokenPrefix: 'TI', status: 'active',
  });
  const counter = await Counter.create({
    organizationId: org._id, eventId: event._id, name: 'C', code: `TC${seq}`,
    status: 'active', stepKeys: ['a'],
  });
  const workflow = await Workflow.create({
    organizationId: org._id, eventId: event._id, name: 'W', status: 'active',
  });
  const version = await WorkflowVersion.create({
    organizationId: org._id, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
    steps: [{ key: 'a', name: 'A', position: 0, estimatedDurationSec: 60, enabled: true, counterIds: [counter._id] }],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  const draftVersion = await WorkflowVersion.create({
    organizationId: org._id, workflowId: workflow._id, versionNumber: 2, status: 'DRAFT',
    steps: [{ key: 'b', name: 'B', position: 0, estimatedDurationSec: 30, enabled: true, counterIds: [counter._id] }],
  });
  return { user, org, token, event, counter, workflow, version, draftVersion };
}

async function issueTicket(t: Tenant) {
  const r = await request(app)
    .post(`/api/v1/events/${t.event._id}/tickets`).set(auth(t.token)).send({});
  return r.body.data.ticket.id as string;
}

describe('UNQU-907 tenant isolation matrix', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('cross-tenant reads → uniform 404 across every resource type', async () => {
    const A = await makeTenant();
    const B = await makeTenant();

    const cases: [string, string][] = [
      ['get', `/api/v1/events/${B.event._id}`],
      ['get', `/api/v1/events/${B.event._id}/queue`],
      ['get', `/api/v1/events/${B.event._id}/tickets`],
      ['get', `/api/v1/events/${B.event._id}/counters`],
      ['get', `/api/v1/events/${B.event._id}/workflows`],
      ['get', `/api/v1/workflows/${B.workflow._id}`],
      ['get', `/api/v1/counters/${B.counter._id}`],
    ];
    for (const [method, path] of cases) {
      const res = await request(app)[method as 'get'](path).set(auth(A.token));
      expect(res.status, `${method.toUpperCase()} ${path}`).toBe(404);
    }
  });

  it('cross-tenant writes → 404, no state change, no audit record', async () => {
    const A = await makeTenant();
    const B = await makeTenant();
    const { ProcessLog } = await import('../src/models/processLog.model.js');
    const before = await ProcessLog.countDocuments({});

    const writes: [string, string, object?][] = [
      ['patch', `/api/v1/events/${B.event._id}`, { name: 'hijack' }],
      ['patch', `/api/v1/workflows/${B.workflow._id}`, { name: 'hijack' }],
      ['post', `/api/v1/workflows/${B.workflow._id}/versions`, {}],
      ['post', `/api/v1/workflows/${B.workflow._id}/activate`, { versionId: String(B.version._id) }],
      ['post', `/api/v1/workflows/${B.workflow._id}/archive`],
      ['patch', `/api/v1/counters/${B.counter._id}`, { name: 'hijack' }],
      ['delete', `/api/v1/counters/${B.counter._id}`],
      ['patch', `/api/v1/workflowversions/${B.draftVersion._id}/steps/b`, { name: 'hijack' }],
      ['delete', `/api/v1/workflowversions/${B.draftVersion._id}/steps/b`],
      ['post', `/api/v1/workflowversions/${B.draftVersion._id}/publish`],
      ['post', `/api/v1/events/${B.event._id}/tickets`, {}],
      ['post', `/api/v1/events/${B.event._id}/counters`, { name: 'X', code: 'X1' }],
    ];
    for (const [method, path, body] of writes) {
      const res = await (request(app) as Record<string, (p: string) => request.Test>)[method](path)
        .set(auth(A.token))
        .send(body ?? {});
      expect([403, 404], `${method.toUpperCase()} ${path} → ${res.status}`).toContain(res.status);
    }
    // B's resources untouched
    expect((await Counter.findById(B.counter._id))!.name).toBe('C');
    expect((await Workflow.findById(B.workflow._id))!.name).toBe('W');
    expect((await WorkflowVersion.findById(B.draftVersion._id))!.status).toBe('DRAFT');
    expect(await ProcessLog.countDocuments({})).toBe(before);
  });

  it('parent-child mixing: foreign versionId on own workflow → 404; foreign counter in step refs → publish 400', async () => {
    const A = await makeTenant();
    const B = await makeTenant();

    // A's workflow + B's version id → version not found within A's workflow
    const act = await request(app)
      .post(`/api/v1/workflows/${A.workflow._id}/activate`)
      .set(auth(A.token))
      .send({ versionId: String(B.version._id) });
    expect(act.status).toBe(404);

    // A draft step referencing B's counter → publish-time validation rejects
    await WorkflowVersion.updateOne(
      { _id: A.draftVersion._id },
      { $set: { 'steps.0.counterIds': [B.counter._id] } },
    );
    const pub = await request(app)
      .post(`/api/v1/workflowversions/${A.draftVersion._id}/publish`)
      .set(auth(A.token));
    expect(pub.status).toBe(400);
    expect((await WorkflowVersion.findById(A.draftVersion._id))!.status).toBe('DRAFT');
  });

  it('ownership fields cannot be overwritten via request body', async () => {
    const A = await makeTenant();
    const B = await makeTenant();

    const res = await request(app)
      .patch(`/api/v1/counters/${A.counter._id}`)
      .set(auth(A.token))
      .send({ name: 'Renamed', organizationId: String(B.org._id), eventId: String(B.event._id) });
    expect(res.status).toBe(400); // strict schema rejects unknown keys
    const c = await Counter.findById(A.counter._id);
    expect(String(c!.organizationId)).toBe(String(A.org._id));
    expect(String(c!.eventId)).toBe(String(A.event._id));
    expect(c!.name).toBe('C');
  });

  it('ticket ops: foreign ticketId → 404 for serve/complete/recall; history scoped', async () => {
    const A = await makeTenant();
    const B = await makeTenant();
    const bt = await issueTicket(B);

    for (const op of ['serve', 'complete', 'recall']) {
      const res = await request(app)
        .post(`/api/v1/tickets/${bt}/${op}`)
        .set(auth(A.token))
        .send({});
      expect(res.status, op).toBe(404);
    }
    // A's history endpoint sees zero B tickets
    const hist = await request(app).get(`/api/v1/events/${A.event._id}/tickets`).set(auth(A.token));
    expect(hist.body.data.tickets).toHaveLength(0);
  });

  it('public capability: lookupToken returns only its own ticket; event param cross-check enforced; no org internals', async () => {
    const A = await makeTenant();
    const B = await makeTenant();

    const issueA = await request(app)
      .post(`/api/v1/public/events/${A.event._id}/tickets`).send({});
    const issueB = await request(app)
      .post(`/api/v1/public/events/${B.event._id}/tickets`).send({});
    const tokA = issueA.body.data.lookupToken as string;
    const tokB = issueB.body.data.lookupToken as string;

    // A's token → only A's ticket; B's event param → cross-check fails
    const own = await request(app).get(`/api/v1/public/tickets/lookup?token=${tokA}`).send();
    expect(own.status).toBe(200);
    expect(own.body.data.ticket.token).toBe(issueA.body.data.ticket.token);
    const cross = await request(app)
      .get(`/api/v1/public/tickets/lookup?token=${tokA}&event=${B.event._id}`).send();
    expect(cross.status).toBe(404);

    // public DTO carries no organizationId / internal ids / lookupToken echo
    const body = JSON.stringify(own.body);
    expect(body).not.toContain(String(A.org._id));
    expect(body).not.toContain('lookupToken');

    // B's token cannot be used to authenticate staff routes
    const staff = await request(app).get(`/api/v1/events/${B.event._id}`).set({ Authorization: `Bearer ${tokB}` });
    expect(staff.status).toBe(401);
    void tokB;
  });

  it('analytics services: cross-tenant eventId → uniform 404 for all aggregations', async () => {
    const { getAverageWaitByStep, getCounterAnalytics, getStepAnalytics } = await import(
      '../src/services/analytics.service.js'
    );
    const A = await makeTenant();
    const B = await makeTenant();
    const tenantA = { userId: A.user._id, organizationId: A.org._id, role: 'ORG_ADMIN' as const };

    for (const fn of [getAverageWaitByStep, getCounterAnalytics, getStepAnalytics]) {
      await expect(fn(tenantA, String(B.event._id))).rejects.toMatchObject({ statusCode: 404 });
    }
  });

  it('malformed and nonexistent identifiers → 404, never a stack/error leak', async () => {
    const A = await makeTenant();
    const bad = 'f'.repeat(24); // valid ObjectId shape, nonexistent
    for (const path of [
      `/api/v1/events/${bad}`,
      `/api/v1/workflows/${bad}`,
      `/api/v1/counters/${bad}`,
      `/api/v1/events/not-an-id`,
    ]) {
      const res = await request(app).get(path).set(auth(A.token));
      expect([400, 404], path).toContain(res.status);
      expect(res.body.error?.code).toBeTruthy();
    }
  });
});
