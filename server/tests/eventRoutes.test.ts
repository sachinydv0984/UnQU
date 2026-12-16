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
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeUser() {
  seq += 1;
  return User.create({
    name: `User ${seq}`,
    email: `ev${seq}@example.com`,
    passwordHash: hashPassword('password-123'),
  });
}

async function makeOrgWithAdmin(role: 'ORG_ADMIN' | 'OPERATOR' = 'ORG_ADMIN') {
  seq += 1;
  const user = await makeUser();
  const org = await Organization.create({ name: `Org ${seq}`, slug: `ev-org-${seq}` });
  await Membership.create({ userId: user._id, organizationId: org._id, role, status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { user, org, token };
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const orgEvents = (orgId: string | Types.ObjectId) => `/api/v1/organizations/${orgId}/events`;
const eventPath = (id: string | Types.ObjectId) => `/api/v1/events/${id}`;

describe('events module (UNQU-302)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  describe('model', () => {
    it('creates with defaults and enforces required fields', async () => {
      const { org } = await makeOrgWithAdmin();
      const event = await Event.create({ organizationId: org._id, name: 'Registration', tokenPrefix: 'reg' });
      expect(event.status).toBe('draft');
      expect(event.tokenPrefix).toBe('REG'); // uppercased by schema
      expect((await Event.collection.indexes()).some((i) => i.key.organizationId === 1 && i.key.status === 1)).toBe(true);
      await expect(Event.create({ name: 'No org' } as never)).rejects.toThrow();
      await expect(Event.create({ organizationId: org._id, name: 'Bad', tokenPrefix: 'toolongprefix' })).rejects.toThrow();
    });

    it('organizationId is immutable', async () => {
      const { org } = await makeOrgWithAdmin();
      const other = await Organization.create({ name: 'Other', slug: `ev-other-${++seq}` });
      const event = await Event.create({ organizationId: org._id, name: 'E', tokenPrefix: 'EV' });
      // Immutable paths are stripped from query updates (same guarantee as
      // Membership — verified by asserting the stored value is unchanged).
      await Event.updateOne({ _id: event._id }, { $set: { organizationId: other._id } });
      const persisted = await Event.findById(event._id);
      expect(String(persisted?.organizationId)).toBe(String(org._id));
    });
  });

  describe('API — org-scoped routes', () => {
    it('admin creates, lists, and reads own-org events', async () => {
      const { org, token } = await makeOrgWithAdmin();
      const created = await request(app)
        .post(orgEvents(org._id))
        .set(auth(token))
        .send({ name: 'Orientation', tokenPrefix: 'ori', description: 'New student orientation' });
      expect(created.status).toBe(201);
      expect(created.body.data.event.status).toBe('draft');
      expect(created.body.data.event.organizationId).toBe(String(org._id));

      const list = await request(app).get(`${orgEvents(org._id)}?status=draft`).set(auth(token));
      expect(list.status).toBe(200);
      expect(list.body.data.events).toHaveLength(1);

      const got = await request(app).get(eventPath(created.body.data.event.id)).set(auth(token));
      expect(got.status).toBe(200);
      expect(got.body.data.event.name).toBe('Orientation');
    });

    it('operator is denied event read AND manage (matrix: no event:* perms)', async () => {
      const { org, token } = await makeOrgWithAdmin('OPERATOR');
      // OPERATOR holds org:read/counter:read/queue:*/ticket:read only —
      // event:read and event:manage are both absent → default-deny 403.
      expect((await request(app).get(orgEvents(org._id)).set(auth(token))).status).toBe(403);
      expect((await request(app).post(orgEvents(org._id)).set(auth(token)).send({ name: 'X' })).status).toBe(403);
    });

    it('rejects invalid input and mass-assignment of privileged fields', async () => {
      const { org, token } = await makeOrgWithAdmin();
      for (const body of [
        {},
        { name: 'X', organizationId: String(new Types.ObjectId()) },
        { name: 'X', status: 'active' },
        { name: 'X', tokenPrefix: 'waytoolongprefix' },
        { name: 'X', activeFrom: '2030-01-01', activeUntil: '2020-01-01' },
      ]) {
        const res = await request(app).post(orgEvents(org._id)).set(auth(token)).send(body);
        expect(res.status).toBe(400);
      }
    });

    it('defaults tokenPrefix from org settings then EVT', async () => {
      const { org, token } = await makeOrgWithAdmin();
      await Organization.updateOne({ _id: org._id }, { $set: { 'settings.tokenPrefix': 'cus' } });
      const res = await request(app).post(orgEvents(org._id)).set(auth(token)).send({ name: 'Custom' });
      expect(res.body.data.event.tokenPrefix).toBe('CUS');
    });
  });

  describe('API — parent-resolved routes', () => {
    it('update/activate/archive follow the lifecycle', async () => {
      const { org, token } = await makeOrgWithAdmin();
      const created = await request(app).post(orgEvents(org._id)).set(auth(token)).send({ name: 'E' });
      const id = created.body.data.event.id;

      expect((await request(app).patch(eventPath(id)).set(auth(token)).send({ name: 'E2', status: 'active' })).status).toBe(400);
      expect((await request(app).patch(eventPath(id)).set(auth(token)).send({ name: 'E2' })).status).toBe(200);

      expect((await request(app).post(`${eventPath(id)}/activate`).set(auth(token))).status).toBe(200);
      // idempotent re-activate
      expect((await request(app).post(`${eventPath(id)}/activate`).set(auth(token))).status).toBe(200);
      // cannot archive while still... wait, active→archive is allowed
      expect((await request(app).post(`${eventPath(id)}/archive`).set(auth(token))).status).toBe(200);
      // archived is terminal
      expect((await request(app).post(`${eventPath(id)}/activate`).set(auth(token))).status).toBe(409);
    });

    it('draft cannot be archived; invalid transitions 409', async () => {
      const { org, token } = await makeOrgWithAdmin();
      const created = await request(app).post(orgEvents(org._id)).set(auth(token)).send({ name: 'D' });
      const id = created.body.data.event.id;
      const res = await request(app).post(`${eventPath(id)}/archive`).set(auth(token));
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('EVENT_INVALID_TRANSITION');
    });

    it('cross-tenant access yields uniform 404 on every route', async () => {
      const adminA = await makeOrgWithAdmin();
      const adminB = await makeOrgWithAdmin();
      const created = await request(app)
        .post(orgEvents(adminA.org._id))
        .set(auth(adminA.token))
        .send({ name: 'Secret Event' });
      const id = created.body.data.event.id;

      for (const attempt of [
        request(app).get(eventPath(id)).set(auth(adminB.token)),
        request(app).patch(eventPath(id)).set(auth(adminB.token)).send({ name: 'Pwned' }),
        request(app).post(`${eventPath(id)}/activate`).set(auth(adminB.token)),
        request(app).post(`${eventPath(id)}/archive`).set(auth(adminB.token)),
        request(app).get(`${orgEvents(adminA.org._id)}`).set(auth(adminB.token)),
      ]) {
        const res = await attempt;
        expect(res.status).toBe(404);
      }
      // nothing mutated
      const persisted = await Event.findById(id);
      expect(persisted?.name).toBe('Secret Event');
      expect(persisted?.status).toBe('draft');
    });

    it('nonexistent event and malformed id → 404/400', async () => {
      const { token } = await makeOrgWithAdmin();
      const ghost = new Types.ObjectId();
      expect((await request(app).get(eventPath(ghost)).set(auth(token))).status).toBe(404);
      expect((await request(app).get('/api/v1/events/not-an-id').set(auth(token))).status).toBe(400);
      expect((await request(app).get(eventPath(ghost))).status).toBe(401);
    });

    it('conflicting org hints rejected on parent-resolved routes', async () => {
      const adminA = await makeOrgWithAdmin();
      const other = await Organization.create({ name: 'X', slug: `ev-x-${++seq}` });
      const created = await request(app).post(orgEvents(adminA.org._id)).set(auth(adminA.token)).send({ name: 'E' });
      const id = created.body.data.event.id;
      const res = await request(app)
        .get(eventPath(id))
        .set(auth(adminA.token))
        .set('x-organization-id', String(other._id));
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('TENANT_MISMATCH');
      // matching hint passes
      const ok = await request(app)
        .get(`${eventPath(id)}?organizationId=${adminA.org._id}`)
        .set(auth(adminA.token));
      expect(ok.status).toBe(200);
    });

    it('suspended org blocks event access (403)', async () => {
      const { org, token } = await makeOrgWithAdmin();
      const created = await request(app).post(orgEvents(org._id)).set(auth(token)).send({ name: 'E' });
      const id = created.body.data.event.id;
      await Organization.updateOne({ _id: org._id }, { $set: { status: 'suspended' } });
      expect((await request(app).get(eventPath(id)).set(auth(token))).status).toBe(403);
      expect((await request(app).get(orgEvents(org._id)).set(auth(token))).status).toBe(403);
    });

    it('invited membership cannot access events', async () => {
      const admin = await makeOrgWithAdmin();
      const invitee = await makeUser();
      await Membership.create({ userId: invitee._id, organizationId: admin.org._id, role: 'OPERATOR', status: 'invited' });
      const token = signAccessToken({ id: String(invitee._id), authVersion: invitee.authVersion });
      expect((await request(app).get(orgEvents(admin.org._id)).set(auth(token))).status).toBe(404);
    });
  });
});
