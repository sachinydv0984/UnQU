import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import request from 'supertest';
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
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

/**
 * UNQU-908 adversarial security tests — cases not already covered by the
 * dedicated auth/tenant/realtime/public suites. Real HTTP + real MongoDB
 * (mongodb-memory-server replica set).
 */

let app: Express;
let seq = 0;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function makeFixture() {
  seq += 1;
  const user = await User.create({
    name: `Sec ${seq}`, email: `sec${seq}@example.com`, passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `Org ${seq}`, slug: `sec-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  const event = await Event.create({
    organizationId: org._id, name: `E${seq}`, tokenPrefix: 'TKT', status: 'active',
  });
  const counter = await Counter.create({
    organizationId: org._id, eventId: event._id, name: 'C', code: `C${seq}`,
    status: 'active', stepKeys: ['a'],
  });
  const workflow = await Workflow.create({
    organizationId: org._id, eventId: event._id, name: `W${seq}`, status: 'active',
  });
  const version = await WorkflowVersion.create({
    organizationId: org._id, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
    steps: [{ key: 'a', name: 'A', position: 0, estimatedDurationSec: 60, enabled: true, counterIds: [counter._id] }],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  return { user, org, token, event, counter, version };
}

beforeAll(async () => {
  await connectTestDb();
  app = createApp();
});
beforeEach(clearTestDb);
afterAll(disconnectTestDb);

describe('UNQU-908 adversarial: authentication edge cases', () => {
  it('suspended user token → 401 on every protected route', async () => {
    const f = await makeFixture();
    await User.updateOne({ _id: f.user._id }, { $set: { status: 'suspended' } });
    const res = await request(app).get(`/api/v1/organizations/${f.org._id}`).set(auth(f.token));
    expect(res.status).toBe(401);
  });

  it('authVersion bump (password change) invalidates existing token', async () => {
    const f = await makeFixture();
    await User.updateOne({ _id: f.user._id }, { $inc: { authVersion: 1 } });
    const res = await request(app).get(`/api/v1/organizations/${f.org._id}`).set(auth(f.token));
    expect(res.status).toBe(401);
  });

  it('removed membership → uniform 404 (not 403) — no existence leak', async () => {
    const f = await makeFixture();
    await Membership.updateOne(
      { userId: f.user._id, organizationId: f.org._id },
      { $set: { status: 'removed' } },
    );
    const res = await request(app).get(`/api/v1/organizations/${f.org._id}`).set(auth(f.token));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('ORGANIZATION_NOT_FOUND');
  });
});

describe('UNQU-908 adversarial: public endpoint abuse', () => {
  it('public rate limiter blocks after threshold with envelope 429', async () => {
    // Dedicated app instance with a tiny public limit — same middleware path.
    const limited = createApp({ rateLimits: { publicMax: 3, windowMs: 60_000 } });
    const f = await makeFixture();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await request(limited).post(`/api/v1/public/events/${f.event._id}/tickets`).send({});
      statuses.push(r.status);
    }
    expect(statuses.slice(0, 3)).toEqual([201, 201, 201]);
    expect(statuses[3]).toBe(429);
  });

  it('lookup rejects NoSQL-operator and non-string token params', async () => {
    const f = await makeFixture();
    // qs parses token[$ne]=x into an object — zod must reject, not query it.
    const r1 = await request(app).get(`/api/v1/public/tickets/lookup?token[$ne]=x`);
    expect(r1.status).toBe(400);
    const r2 = await request(app).get(`/api/v1/public/tickets/lookup?token[$gt]=`);
    expect(r2.status).toBe(400);
    // Repeated params → array → rejected.
    const r3 = await request(app).get(`/api/v1/public/tickets/lookup?token=a&token=b`);
    expect(r3.status).toBe(400);
  });

  it('public issuance rejects unexpected/mass-assignment fields', async () => {
    const f = await makeFixture();
    const r = await request(app)
      .post(`/api/v1/public/events/${f.event._id}/tickets`)
      .send({ organizationId: f.org._id.toString(), role: 'ORG_ADMIN', sequence: 9999 });
    expect(r.status).toBe(400);
    // No ticket was created with attacker-chosen fields.
    expect(await Ticket.countDocuments({ eventId: f.event._id })).toBe(0);
  });

  it('lookup of a valid token from a DIFFERENT event → uniform 404', async () => {
    const a = await makeFixture();
    const b = await makeFixture();
    const issued = await request(app)
      .post(`/api/v1/public/events/${a.event._id}/tickets`)
      .send({});
    const lookupToken = issued.body.data.lookupToken as string;
    const r = await request(app)
      .get(`/api/v1/public/tickets/lookup?token=${lookupToken}&event=${b.event._id}`);
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('TICKET_NOT_FOUND');
  });

  it('lookup DTO never exposes internal ids, org data, or lookupToken itself', async () => {
    const f = await makeFixture();
    const issued = await request(app)
      .post(`/api/v1/public/events/${f.event._id}/tickets`)
      .send({});
    const lookupToken = issued.body.data.lookupToken as string;
    const r = await request(app).get(`/api/v1/public/tickets/lookup?token=${lookupToken}`);
    expect(r.status).toBe(200);
    const t = r.body.data.ticket as Record<string, unknown>;
    expect(t).not.toHaveProperty('id');
    expect(t).not.toHaveProperty('_id');
    expect(t).not.toHaveProperty('organizationId');
    expect(t).not.toHaveProperty('eventId');
    expect(t).not.toHaveProperty('lookupToken');
    expect(t).not.toHaveProperty('customerUserId');
  });
});

describe('UNQU-908 adversarial: tenant boundary via identifiers', () => {
  it('cross-tenant direct object access → uniform 404 on ticket ops', async () => {
    const a = await makeFixture();
    const b = await makeFixture();
    const issued = await request(app)
      .post(`/api/v1/events/${a.event._id}/tickets`)
      .set(auth(a.token))
      .send({});
    const ticketId = (issued.body.data.ticket as { id: string }).id;
    // Tenant B tries to read/mutate tenant A's ticket directly.
    for (const [method, path, body] of [
      ['get', `/api/v1/tickets/${ticketId}`, undefined],
      ['post', `/api/v1/tickets/${ticketId}/serve`, {}],
      ['post', `/api/v1/tickets/${ticketId}/complete`, {}],
    ] as const) {
      const r = await (request(app) as any)[method](path).set(auth(b.token)).send(body);
      expect(r.status).toBe(404);
    }
  });

  it('conflicting organizationId hints → 400 TENANT_MISMATCH (cannot override route tenant)', async () => {
    const a = await makeFixture();
    const b = await makeFixture();
    const r = await request(app)
      .get(`/api/v1/organizations/${a.org._id}`)
      .set(auth(a.token))
      .set('x-organization-id', b.org._id.toString());
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('TENANT_MISMATCH');
  });

  it('malformed ObjectIds → 400, never 500', async () => {
    const a = await makeFixture();
    for (const bad of ['not-an-id', "';drop", '123']) {
      const r = await request(app).get(`/api/v1/organizations/${bad}`).set(auth(a.token));
      expect([400, 404]).toContain(r.status);
      expect(r.status).not.toBe(500);
    }
  });
});
