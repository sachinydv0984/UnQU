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
import { Ticket } from '../src/models/ticket.model.js';
import { Sequence } from '../src/models/sequence.model.js';
import { ProcessLog } from '../src/models/processLog.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeUser() {
  seq += 1;
  return User.create({
    name: `User ${seq}`,
    email: `tkt${seq}@example.com`,
    passwordHash: hashPassword('password-123'),
  });
}

async function makeTenant(role: 'ORG_ADMIN' | 'OPERATOR' = 'ORG_ADMIN') {
  seq += 1;
  const user = await makeUser();
  const org = await Organization.create({ name: `Org ${seq}`, slug: `tkt-org-${seq}` });
  await Membership.create({ userId: user._id, organizationId: org._id, role, status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { user, org, token };
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const issuePath = (eventId: Types.ObjectId | string) => `/api/v1/events/${eventId}/tickets`;

const step = (key: string, position: number, enabled = true) => ({
  key,
  name: `Step ${key}`,
  position,
  estimatedDurationSec: 300,
  enabled,
  counterIds: [],
});

/**
 * Full issuable fixture: active event (open window, prefix TKT) + active
 * workflow + PUBLISHED v1 with steps [disabled first, enabled alpha, beta].
 */
async function makeIssuable() {
  const t = await makeTenant();
  const event = await Event.create({
    organizationId: t.org._id,
    name: `Event ${seq}`,
    tokenPrefix: 'TKT',
    status: 'active',
  });
  const workflow = await Workflow.create({
    organizationId: t.org._id,
    eventId: event._id,
    name: `WF ${seq}`,
    status: 'active',
  });
  const version = await WorkflowVersion.create({
    organizationId: t.org._id,
    workflowId: workflow._id,
    versionNumber: 1,
    status: 'PUBLISHED',
    steps: [step('setup', 0, false), step('alpha', 1), step('beta', 2)],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  workflow.activeVersionId = version._id;
  return { ...t, event, workflow, version };
}

async function issue(token: string, eventId: Types.ObjectId | string, body: unknown = {}) {
  return request(app).post(issuePath(eventId)).set(auth(token)).send(body as object);
}

describe('ticket issuance (UNQU-402)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  describe('issuance', () => {
    it('issues ticket: token TKT-1, WAITING at first ENABLED step, immutable pin, ProcessLog entry', async () => {
      const { token, event, version, user } = await makeIssuable();
      const res = await issue(token, event._id, { customerRef: 'phone-123', idempotencyKey: 'k1' });
      expect(res.status).toBe(201);
      const tk = res.body.data.ticket;
      expect(tk.token).toBe('TKT-1');
      expect(tk.sequence).toBe(1);
      expect(tk.status).toBe('WAITING');
      expect(tk.currentStepKey).toBe('alpha'); // 'setup' disabled → skipped
      expect(tk.workflowVersionId).toBe(String(version._id));
      expect(tk.customerRef).toBe('phone-123');

      const persisted = await Ticket.findById(tk.id);
      expect(String(persisted?.organizationId)).toBe(String((await Organization.findOne({ name: /Org/ }))?._id));
      expect(persisted?.workflowVersionId.toString()).toBe(String(version._id));

      const log = await ProcessLog.findOne({ ticketId: persisted?._id });
      expect(log?.action).toBe('ticket.issue');
      expect(log?.actorType).toBe('USER');
      expect(log?.actorId?.toString()).toBe(String(user._id));
      expect(log?.workflowVersionId?.toString()).toBe(String(version._id));
    });

    it('sequences increment atomically: 5 concurrent issues → TKT-1..5 unique', async () => {
      const { token, event } = await makeIssuable();
      const results = await Promise.all(
        Array.from({ length: 5 }, () => issue(token, event._id)),
      );
      expect(results.every((r) => r.status === 201)).toBe(true);
      const tokens = results.map((r) => r.body.data.ticket.token).sort();
      expect(tokens).toEqual(['TKT-1', 'TKT-2', 'TKT-3', 'TKT-4', 'TKT-5']);
      const count = await Ticket.countDocuments({ eventId: event._id });
      expect(count).toBe(5);
      const seqDoc = await Sequence.findById(`event:${event._id}:token`);
      expect(seqDoc?.value).toBe(5);
    });

    it('sequences are per-event: two events produce independent TKT-1 tokens', async () => {
      const a = await makeIssuable();
      const b = await makeIssuable();
      const ra = await issue(a.token, a.event._id);
      const rb = await issue(b.token, b.event._id);
      expect(ra.body.data.ticket.token).toBe('TKT-1');
      expect(rb.body.data.ticket.token).toBe('TKT-1');
      // same token string, different events — uniqueness is (eventId, token)
      const dup = await Ticket.find({ token: 'TKT-1' });
      expect(dup).toHaveLength(2);
    });
  });

  describe('guards', () => {
    it('rejects non-active event (draft/archived) and out-of-window event → 409 EVENT_NOT_ACTIVE', async () => {
      const { token, event } = await makeIssuable();
      await Event.updateOne({ _id: event._id }, { $set: { status: 'draft' } });
      expect((await issue(token, event._id)).status).toBe(409);
      await Event.updateOne({ _id: event._id }, { $set: { status: 'active' } });

      await Event.updateOne(
        { _id: event._id },
        { $set: { activeUntil: new Date(Date.now() - 1000) } },
      );
      const res = await issue(token, event._id);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('EVENT_NOT_ACTIVE');
    });

    it('rejects when no active workflow / no activeVersionId / version not PUBLISHED → 409', async () => {
      const { token, event, workflow, version } = await makeIssuable();

      // workflow draft → NO_ACTIVE_WORKFLOW
      await Workflow.updateOne({ _id: workflow._id }, { $set: { status: 'draft' } });
      let res = await issue(token, event._id);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('NO_ACTIVE_WORKFLOW');
      await Workflow.updateOne({ _id: workflow._id }, { $set: { status: 'active' } });

      // activeVersionId unset → NO_ACTIVE_VERSION
      await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: null } });
      res = await issue(token, event._id);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('NO_ACTIVE_VERSION');
      await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });

      // version not PUBLISHED → NO_ACTIVE_VERSION
      await WorkflowVersion.updateOne({ _id: version._id }, { $set: { status: 'DRAFT' } });
      res = await issue(token, event._id);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('NO_ACTIVE_VERSION');
    });

    it('security: 401 unauth, 404 cross-tenant/nonexistent, 400 bad id/body, 403 suspended org', async () => {
      const { token, event } = await makeIssuable();
      const other = await makeTenant();
      const op = await makeTenant('OPERATOR');

      expect((await request(app).post(issuePath(event._id))).status).toBe(401);
      expect((await issue(other.token, event._id)).status).toBe(404);
      expect((await issue(token, new Types.ObjectId())).status).toBe(404);
      expect((await request(app).post('/api/v1/events/bad-id/tickets').set(auth(token))).status).toBe(400);
      expect((await issue(token, event._id, { bogus: 1 })).status).toBe(400);
      // OPERATOR holds queue:operate → issuance allowed for staff
      const opEvent = await Event.create({
        organizationId: op.org._id, name: 'OpEvt', tokenPrefix: 'OP', status: 'active',
      });
      const opWf = await Workflow.create({
        organizationId: op.org._id, eventId: opEvent._id, name: 'OpWF', status: 'active',
      });
      const opV = await WorkflowVersion.create({
        organizationId: op.org._id, workflowId: opWf._id, versionNumber: 1,
        status: 'PUBLISHED',
        steps: [step('a', 0)], publishedAt: new Date(),
      });
      await Workflow.updateOne({ _id: opWf._id }, { $set: { activeVersionId: opV._id } });
      expect((await issue(op.token, opEvent._id)).status).toBe(201);

      const sus = await makeIssuable();
      await Organization.updateOne({ _id: sus.org._id }, { $set: { status: 'suspended' } });
      expect((await issue(sus.token, sus.event._id)).status).toBe(403);
    });
  });

  describe('pinning & races', () => {
    it('ticket pin survives rollback and new publish — bound version resolvable', async () => {
      const { token, event, workflow, version: v1 } = await makeIssuable();
      const tk = (await issue(token, event._id)).body.data.ticket;
      expect(tk.workflowVersionId).toBe(String(v1._id));

      // publish v2 and re-point (simulating rollback scenario via direct writes)
      const v2 = await WorkflowVersion.create({
        organizationId: (await Workflow.findById(workflow._id))!.organizationId,
        workflowId: workflow._id,
        versionNumber: 2,
        status: 'PUBLISHED',
        steps: [step('alpha', 0), step('beta', 1), step('gamma', 2)],
        publishedAt: new Date(),
      });
      await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: v2._id } });

      const persisted = await Ticket.findById(tk.id);
      expect(String(persisted?.workflowVersionId)).toBe(String(v1._id)); // pin unchanged

      // new ticket binds v2
      const tk2 = (await issue(token, event._id)).body.data.ticket;
      expect(tk2.workflowVersionId).toBe(String(v2._id));
      expect(tk2.currentStepKey).toBe('alpha');
    });

    it('concurrent issuance vs publish: pin is always a PUBLISHED version of the workflow', async () => {
      const { token, event, workflow, version: v1 } = await makeIssuable();
      const v2 = await WorkflowVersion.create({
        organizationId: v1.organizationId,
        workflowId: workflow._id,
        versionNumber: 2,
        status: 'PUBLISHED',
        steps: [step('only', 0)],
        publishedAt: new Date(),
      });
      const [issueRes, activateRes] = await Promise.all([
        issue(token, event._id),
        request(app)
          .post(`/api/v1/workflows/${workflow._id}/activate`)
          .set(auth(token))
          .send({ versionId: String(v2._id) }),
      ]);
      expect(issueRes.status).toBe(201);
      expect(activateRes.status).toBe(200);
      const pin = issueRes.body.data.ticket.workflowVersionId;
      expect([String(v1._id), String(v2._id)]).toContain(pin);
      // whichever won, the pinned version is PUBLISHED and belongs to workflow
      const pinned = await WorkflowVersion.findById(pin);
      expect(pinned?.status).toBe('PUBLISHED');
      expect(String(pinned?.workflowId)).toBe(String(workflow._id));
    });
  });
});
