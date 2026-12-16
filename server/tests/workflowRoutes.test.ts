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
import { createWorkflow } from '../src/services/workflow.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeUser() {
  seq += 1;
  return User.create({
    name: `User ${seq}`,
    email: `wf${seq}@example.com`,
    passwordHash: hashPassword('password-123'),
  });
}

async function makeTenant(role: 'ORG_ADMIN' | 'OPERATOR' = 'ORG_ADMIN') {
  seq += 1;
  const user = await makeUser();
  const org = await Organization.create({ name: `Org ${seq}`, slug: `wf-org-${seq}` });
  await Membership.create({ userId: user._id, organizationId: org._id, role, status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  const event = await Event.create({ organizationId: org._id, name: `Event ${seq}`, tokenPrefix: 'EV' });
  const tenant = { userId: user._id, organizationId: org._id, role };
  return { user, org, token, event, tenant };
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const eventWorkflows = (eventId: string | Types.ObjectId) => `/api/v1/events/${eventId}/workflows`;
const workflowPath = (id: string | Types.ObjectId) => `/api/v1/workflows/${id}`;

async function createViaApi(token: string, eventId: Types.ObjectId, name = 'Workflow') {
  const res = await request(app)
    .post(eventWorkflows(eventId))
    .set(auth(token))
    .send({ name });
  expect(res.status).toBe(201);
  return res.body.data.workflow as { id: string; status: string };
}

describe('workflows module (UNQU-303)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  describe('model & indexes', () => {
    it('workflow + initial DRAFT v1 version created atomically', async () => {
      const { tenant, event } = await makeTenant();
      const wf = await createWorkflow(tenant, event._id, { name: 'Checkout Flow' });
      expect(wf.status).toBe('draft');
      const versions = await WorkflowVersion.find({ workflowId: wf._id });
      expect(versions).toHaveLength(1);
      expect(versions[0].versionNumber).toBe(1);
      expect(versions[0].status).toBe('DRAFT');
      expect(versions[0].steps).toEqual([]);
      expect(String(versions[0].organizationId)).toBe(String(tenant.organizationId));
    });

    it('deploys the A-13 partial unique index and version-unique index', async () => {
      const { tenant, event } = await makeTenant();
      await createWorkflow(tenant, event._id, { name: 'W' });
      const wfIndexes = await Workflow.collection.indexes();
      const partial = wfIndexes.find(
        (i) => i.unique === true && i.partialFilterExpression?.status === 'active',
      );
      expect(partial).toBeDefined();
      expect(partial?.key).toEqual({ eventId: 1 });
      const vIndexes = await WorkflowVersion.collection.indexes();
      expect(
        vIndexes.some(
          (i) => i.unique === true && i.key.workflowId === 1 && i.key.versionNumber === 1,
        ),
      ).toBe(true);
    });

    it('MongoDB itself rejects a second ACTIVE workflow per event', async () => {
      const { tenant, event, org } = await makeTenant();
      const w1 = await Workflow.create({ organizationId: org._id, eventId: event._id, name: 'A', status: 'active' });
      await expect(
        Workflow.create({ organizationId: org._id, eventId: event._id, name: 'B', status: 'active' }),
      ).rejects.toMatchObject({ code: 11000 });
      // draft + archived coexist freely
      await Workflow.create({ organizationId: org._id, eventId: event._id, name: 'C', status: 'draft' });
      await Workflow.create({ organizationId: org._id, eventId: event._id, name: 'D', status: 'archived' });
      expect(await Workflow.countDocuments({ eventId: event._id })).toBe(3); // A + C + D (B rejected)
      expect(String(w1.status)).toBe('active');
    });

    it('ownership fields are immutable', async () => {
      const { tenant, event } = await makeTenant();
      const wf = await createWorkflow(tenant, event._id, { name: 'W' });
      const otherOrg = await Organization.create({ name: 'O', slug: `wf-o-${++seq}` });
      await Workflow.updateOne({ _id: wf._id }, { $set: { organizationId: otherOrg._id, eventId: new Types.ObjectId() } });
      const persisted = await Workflow.findById(wf._id);
      expect(String(persisted?.organizationId)).toBe(String(tenant.organizationId));
      expect(String(persisted?.eventId)).toBe(String(event._id));
    });

    it('transaction rolls back when version creation fails', async () => {
      const { tenant, event } = await makeTenant();
      vi.spyOn(WorkflowVersion, 'create').mockRejectedValueOnce(new Error('forced failure'));
      await expect(createWorkflow(tenant, event._id, { name: 'W' })).rejects.toThrow('forced failure');
      vi.restoreAllMocks();
      expect(await Workflow.countDocuments({ eventId: event._id })).toBe(0);
      expect(await WorkflowVersion.countDocuments({})).toBe(0);
    });
  });

  describe('API — collection routes (/events/:eventId/workflows)', () => {
    it('admin creates, lists, and reads workflows for own event', async () => {
      const { token, event } = await makeTenant();
      const wf = await createViaApi(token, event._id, 'Flow A');
      await createViaApi(token, event._id, 'Flow B');

      const list = await request(app).get(`${eventWorkflows(event._id)}?status=draft`).set(auth(token));
      expect(list.status).toBe(200);
      expect(list.body.data.workflows).toHaveLength(2);

      const got = await request(app).get(workflowPath(wf.id)).set(auth(token));
      expect(got.status).toBe(200);
      expect(got.body.data.workflow.name).toBe('Flow A');
    });

    it('rejects invalid bodies and privileged fields', async () => {
      const { token, event } = await makeTenant();
      for (const body of [
        {},
        { name: 'X', status: 'active' },
        { name: 'X', organizationId: String(new Types.ObjectId()) },
        { name: 'X', eventId: String(new Types.ObjectId()) },
      ]) {
        const res = await request(app).post(eventWorkflows(event._id)).set(auth(token)).send(body);
        expect(res.status).toBe(400);
      }
    });

    it('operator denied (no workflow:* perms)', async () => {
      const { token, event } = await makeTenant('OPERATOR');
      expect((await request(app).get(eventWorkflows(event._id)).set(auth(token))).status).toBe(403);
      expect((await request(app).post(eventWorkflows(event._id)).set(auth(token)).send({ name: 'X' })).status).toBe(403);
    });

    it('nonexistent and cross-tenant events → uniform 404', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      expect((await request(app).get(eventWorkflows(new Types.ObjectId())).set(auth(a.token))).status).toBe(404);
      expect((await request(app).post(eventWorkflows(b.event._id)).set(auth(a.token)).send({ name: 'X' })).status).toBe(404);
      expect((await request(app).get(eventWorkflows(b.event._id)).set(auth(a.token))).status).toBe(404);
      expect((await request(app).post(eventWorkflows(a.event._id)).set(auth(a.token)).send({ name: 'X' })).status).toBe(201);
    });
  });

  describe('API — item routes (/workflows/:workflowId)', () => {
    it('PATCH updates name only; status/ownership rejected', async () => {
      const { token, event } = await makeTenant();
      const wf = await createViaApi(token, event._id);
      expect((await request(app).patch(workflowPath(wf.id)).set(auth(token)).send({ name: 'Renamed' })).status).toBe(200);
      for (const body of [{ status: 'active' }, { organizationId: String(new Types.ObjectId()) }, { eventId: String(new Types.ObjectId()) }, {}]) {
        expect((await request(app).patch(workflowPath(wf.id)).set(auth(token)).send(body)).status).toBe(400);
      }
    });

    it('lifecycle: draft→active→archived, invalid transitions 409', async () => {
      const { token, event } = await makeTenant();
      const wf = await createViaApi(token, event._id);

      // draft cannot be archived
      let res = await request(app).post(`${workflowPath(wf.id)}/archive`).set(auth(token));
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('WORKFLOW_INVALID_TRANSITION');

      res = await request(app).post(`${workflowPath(wf.id)}/activate`).set(auth(token));
      expect(res.status).toBe(200);
      expect(res.body.data.workflow.status).toBe('active');
      // idempotent re-activate
      expect((await request(app).post(`${workflowPath(wf.id)}/activate`).set(auth(token))).status).toBe(200);

      res = await request(app).post(`${workflowPath(wf.id)}/archive`).set(auth(token));
      expect(res.status).toBe(200);
      expect(res.body.data.workflow.status).toBe('archived');
      // terminal: cannot reactivate or re-archive-into-active
      expect((await request(app).post(`${workflowPath(wf.id)}/activate`).set(auth(token))).status).toBe(409);
      expect((await request(app).patch(workflowPath(wf.id)).set(auth(token)).send({ name: 'Nope' })).status).toBe(409);
      expect((await request(app).patch(workflowPath(wf.id)).set(auth(token)).send({ name: 'Nope' })).body.error.code).toBe('WORKFLOW_ARCHIVED');
    });

    it('second ACTIVE workflow rejected 409; archive frees the slot', async () => {
      const { token, event } = await makeTenant();
      const w1 = await createViaApi(token, event._id, 'First');
      const w2 = await createViaApi(token, event._id, 'Second');
      const w3 = await createViaApi(token, event._id, 'Third');

      expect((await request(app).post(`${workflowPath(w1.id)}/activate`).set(auth(token))).status).toBe(200);
      const conflict = await request(app).post(`${workflowPath(w2.id)}/activate`).set(auth(token));
      expect(conflict.status).toBe(409);
      expect(conflict.body.error.code).toBe('ACTIVE_WORKFLOW_EXISTS');
      // loser stayed draft; w3 also still draft — multiple drafts coexist
      const drafts = await Workflow.find({ eventId: event._id, status: 'draft' });
      expect(drafts).toHaveLength(2);

      // archiving the active one frees the slot for another activation
      await request(app).post(`${workflowPath(w1.id)}/archive`).set(auth(token));
      expect((await request(app).post(`${workflowPath(w2.id)}/activate`).set(auth(token))).status).toBe(200);
      expect((await request(app).post(`${workflowPath(w3.id)}/activate`).set(auth(token))).status).toBe(409);
    });

    it('concurrent activations: exactly one wins, one ACTIVE remains', async () => {
      const { token, event } = await makeTenant();
      const w1 = await createViaApi(token, event._id, 'A');
      const w2 = await createViaApi(token, event._id, 'B');

      const [r1, r2] = await Promise.all([
        request(app).post(`${workflowPath(w1.id)}/activate`).set(auth(token)),
        request(app).post(`${workflowPath(w2.id)}/activate`).set(auth(token)),
      ]);
      const statuses = [r1.status, r2.status].sort();
      expect(statuses).toEqual([200, 409]);

      const active = await Workflow.find({ eventId: event._id, status: 'active' });
      expect(active).toHaveLength(1);
      const drafts = await Workflow.find({ eventId: event._id, status: 'draft' });
      expect(drafts).toHaveLength(1);
    });

    it('cross-tenant access → uniform 404 on every item route', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      const wf = await createViaApi(a.token, a.event._id, 'Secret');

      for (const attempt of [
        request(app).get(workflowPath(wf.id)).set(auth(b.token)),
        request(app).patch(workflowPath(wf.id)).set(auth(b.token)).send({ name: 'Pwn' }),
        request(app).post(`${workflowPath(wf.id)}/activate`).set(auth(b.token)),
        request(app).post(`${workflowPath(wf.id)}/archive`).set(auth(b.token)),
      ]) {
        expect((await attempt).status).toBe(404);
      }
      const persisted = await Workflow.findById(wf.id);
      expect(persisted?.name).toBe('Secret');
      expect(persisted?.status).toBe('draft');
    });

    it('nonexistent/malformed workflow id → 404/400; unauthenticated → 401', async () => {
      const { token } = await makeTenant();
      expect((await request(app).get(workflowPath(new Types.ObjectId())).set(auth(token))).status).toBe(404);
      expect((await request(app).get('/api/v1/workflows/bad-id').set(auth(token))).status).toBe(400);
      expect((await request(app).get(workflowPath(new Types.ObjectId()))).status).toBe(401);
    });

    it('conflicting org hints rejected on parent-resolved routes', async () => {
      const a = await makeTenant();
      const other = await Organization.create({ name: 'X', slug: `wf-x-${++seq}` });
      const wf = await createViaApi(a.token, a.event._id);
      const res = await request(app)
        .get(workflowPath(wf.id))
        .set(auth(a.token))
        .set('x-organization-id', String(other._id));
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('TENANT_MISMATCH');
    });

    it('suspended org blocks workflow access (403)', async () => {
      const { token, event, org } = await makeTenant();
      const wf = await createViaApi(token, event._id);
      await Organization.updateOne({ _id: org._id }, { $set: { status: 'suspended' } });
      expect((await request(app).get(workflowPath(wf.id)).set(auth(token))).status).toBe(403);
      expect((await request(app).get(eventWorkflows(event._id)).set(auth(token))).status).toBe(403);
    });
  });
});
