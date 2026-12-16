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
import { WorkflowVersion } from '../src/models/workflowVersion.model.js';
import { Counter } from '../src/models/counter.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeUser() {
  seq += 1;
  return User.create({
    name: `User ${seq}`, email: `as${seq}@example.com`, passwordHash: hashPassword('password-123'),
  });
}

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function makeFixture() {
  const admin = await makeUser();
  const org = await Organization.create({
    name: `Org ${seq}`, slug: `as-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: admin._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const adminToken = signAccessToken({ id: String(admin._id), authVersion: admin.authVersion });
  const event = await Event.create({
    organizationId: org._id, name: `E${seq}`, tokenPrefix: 'TKT', status: 'active',
  });
  const workflow = await Workflow.create({
    organizationId: org._id, eventId: event._id, name: `W${seq}`, status: 'active',
  });
  const counter = await Counter.create({
    organizationId: org._id, eventId: event._id, name: 'C1', code: `C${seq}`,
    status: 'active', stepKeys: ['a'],
  });
  const v1 = await WorkflowVersion.create({
    organizationId: org._id, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
    steps: [{ key: 'a', name: 'A', position: 0, estimatedDurationSec: 60, enabled: true, counterIds: [] }],
    publishedAt: new Date(),
  });
  const v2 = await WorkflowVersion.create({
    organizationId: org._id, workflowId: workflow._id, versionNumber: 2, status: 'DRAFT',
    steps: [],
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: v1._id } });
  return { admin, org, adminToken, event, workflow, counter, v1, v2 };
}

describe('UNQU-712 admin console backend surface', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('GET /workflows/:id returns workflow + full version history', async () => {
    const f = await makeFixture();
    const res = await request(app).get(`/api/v1/workflows/${f.workflow._id}`).set(auth(f.adminToken));
    expect(res.status).toBe(200);
    expect(res.body.data.workflow.id).toBe(String(f.workflow._id));
    expect(res.body.data.versions).toHaveLength(2);
    const nums = res.body.data.versions.map((v: { versionNumber: number }) => v.versionNumber);
    expect(nums).toEqual([1, 2]);
    const v1 = res.body.data.versions[0];
    expect(v1.status).toBe('PUBLISHED');
    expect(v1.steps[0].key).toBe('a');
    expect(res.body.data.workflow.activeVersionId).toBe(String(f.v1._id));
    // OPERATOR lacks workflow:read → 403; unauth → 401; cross-tenant → 404
    const op = await makeUser();
    await Membership.create({ userId: op._id, organizationId: f.org._id, role: 'OPERATOR', status: 'active' });
    const opToken = signAccessToken({ id: String(op._id), authVersion: op.authVersion });
    expect((await request(app).get(`/api/v1/workflows/${f.workflow._id}`).set(auth(opToken))).status).toBe(403);
    expect((await request(app).get(`/api/v1/workflows/${f.workflow._id}`)).status).toBe(401);
    const other = await makeUser();
    const otherOrg = await Organization.create({ name: 'O2', slug: `as2-${seq}` });
    await Membership.create({ userId: other._id, organizationId: otherOrg._id, role: 'ORG_ADMIN', status: 'active' });
    const otherToken = signAccessToken({ id: String(other._id), authVersion: other.authVersion });
    expect((await request(app).get(`/api/v1/workflows/${f.workflow._id}`).set(auth(otherToken))).status).toBe(404);
  });

  it('GET /counters/:id/assignments lists assignments with user info; admin-only', async () => {
    const f = await makeFixture();
    const op = await makeUser();
    await Membership.create({ userId: op._id, organizationId: f.org._id, role: 'OPERATOR', status: 'active' });
    const opToken = signAccessToken({ id: String(op._id), authVersion: op.authVersion });

    // grant via existing POST
    const grant = await request(app)
      .post(`/api/v1/counters/${f.counter._id}/assignments`)
      .set(auth(f.adminToken))
      .send({ userId: String(op._id) });
    expect(grant.status).toBe(201);

    const res = await request(app)
      .get(`/api/v1/counters/${f.counter._id}/assignments`)
      .set(auth(f.adminToken));
    expect(res.status).toBe(200);
    expect(res.body.data.assignments).toHaveLength(1);
    expect(res.body.data.assignments[0].status).toBe('active');
    expect(res.body.data.assignments[0].user.email).toBe(op.email);

    // OPERATOR lacks assignment:manage → 403; unauth → 401; unknown → 404
    expect(
      (await request(app).get(`/api/v1/counters/${f.counter._id}/assignments`).set(auth(opToken))).status,
    ).toBe(403);
    expect((await request(app).get(`/api/v1/counters/${f.counter._id}/assignments`)).status).toBe(401);
    expect(
      (await request(app).get(`/api/v1/counters/${new Types.ObjectId()}/assignments`).set(auth(f.adminToken))).status,
    ).toBe(404);
  });
});
