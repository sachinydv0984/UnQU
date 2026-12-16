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
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeUser() {
  seq += 1;
  return User.create({
    name: `User ${seq}`,
    email: `pub${seq}@example.com`,
    passwordHash: hashPassword('password-123'),
  });
}

async function makeTenant(role: 'ORG_ADMIN' | 'OPERATOR' = 'ORG_ADMIN') {
  seq += 1;
  const user = await makeUser();
  const org = await Organization.create({ name: `Org ${seq}`, slug: `pub-org-${seq}` });
  await Membership.create({ userId: user._id, organizationId: org._id, role, status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  const event = await Event.create({ organizationId: org._id, name: `Event ${seq}`, tokenPrefix: 'EV' });
  const workflow = await Workflow.create({
    organizationId: org._id,
    eventId: event._id,
    name: `WF ${seq}`,
    status: 'draft',
  });
  const version = await WorkflowVersion.create({
    organizationId: org._id,
    workflowId: workflow._id,
    versionNumber: 1,
    status: 'DRAFT',
    steps: [],
  });
  return { user, org, token, event, workflow, version };
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const publishPath = (versionId: string | Types.ObjectId) =>
  `/api/v1/workflowversions/${versionId}/publish`;

const validStep = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  name: `Step ${key}`,
  estimatedDurationSec: 300,
  ...extra,
});

async function addStep(token: string, versionId: Types.ObjectId, body: unknown) {
  return request(app).post(`/api/v1/workflowversions/${versionId}/steps`).set(auth(token)).send(body as object);
}

async function publish(token: string, versionId: Types.ObjectId) {
  return request(app).post(publishPath(versionId)).set(auth(token));
}

/** Seed a publishable DRAFT version with two valid steps. */
async function makePublishable() {
  const t = await makeTenant();
  await addStep(t.token, t.version._id, validStep('alpha'));
  await addStep(t.token, t.version._id, validStep('beta', { enabled: false }));
  return t;
}

describe('workflow version publish (UNQU-311)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  describe('validation (BR-WF-02)', () => {
    it('publishes a valid version: status→PUBLISHED, publishedAt/By set, activeVersionId flipped', async () => {
      const { token, version, workflow, user } = await makePublishable();
      const res = await publish(token, version._id);
      expect(res.status).toBe(200);
      const v = res.body.data.version;
      expect(v.status).toBe('PUBLISHED');
      expect(v.publishedBy).toBe(String(user._id));
      expect(v.publishedAt).toBeTruthy();
      expect(v.steps).toHaveLength(2);
      const wf = await Workflow.findById(workflow._id);
      expect(String(wf?.activeVersionId)).toBe(String(version._id));
    });

    it('rejects empty steps, all-disabled, zero durations, unordered positions, dup keys → 400; state unchanged', async () => {
      // empty
      let t = await makeTenant();
      let res = await publish(t.token, t.version._id);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('WORKFLOW_VALIDATION_FAILED');

      // all disabled
      t = await makeTenant();
      await addStep(t.token, t.version._id, validStep('alpha', { enabled: false }));
      res = await publish(t.token, t.version._id);
      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain('enabled');

      // zero duration (enabled step)
      t = await makeTenant();
      await addStep(t.token, t.version._id, validStep('alpha', { estimatedDurationSec: 0 }));
      res = await publish(t.token, t.version._id);
      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain('estimatedDurationSec');

      // zero duration on DISABLED step also rejected (BR-WF-02: all steps)
      t = await makeTenant();
      await addStep(t.token, t.version._id, validStep('alpha'));
      await addStep(t.token, t.version._id, validStep('beta', { enabled: false, estimatedDurationSec: 0 }));
      res = await publish(t.token, t.version._id);
      expect(res.status).toBe(400);

      // unordered positions + duplicate keys: seeded directly (API can't produce them)
      t = await makeTenant();
      await WorkflowVersion.updateOne(
        { _id: t.version._id },
        {
          $set: {
            steps: [
              { key: 'a', name: 'A', position: 1, estimatedDurationSec: 10, enabled: true, counterIds: [] },
              { key: 'a', name: 'A2', position: 0, estimatedDurationSec: 10, enabled: true, counterIds: [] },
            ],
          },
        },
      );
      res = await publish(t.token, t.version._id);
      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(/duplicate|strictly increasing/);

      // every rejection leaves version DRAFT and pointer unset
      const persisted = await WorkflowVersion.findById(t.version._id);
      expect(persisted?.status).toBe('DRAFT');
      const wf = await Workflow.findById(t.workflow._id);
      expect(wf?.activeVersionId).toBeUndefined();
    });

    it('position gaps still publish (total-order, not contiguity required)', async () => {
      const { token, version } = await makePublishable();
      // delete beta → alpha keeps position 0; gap impossible with 1 step; add third then delete middle
      await addStep(token, version._id, validStep('gamma'));
      // steps now alpha(0), beta(1), gamma(2); delete beta → gap at 1
      await request(app).delete(`/api/v1/workflowversions/${version._id}/steps/beta`).set(auth(token));
      const res = await publish(token, version._id);
      expect(res.status).toBe(200);
      expect(res.body.data.version.steps.map((s: {position:number}) => s.position)).toEqual([0, 2]);
    });
  });

  describe('lifecycle & security', () => {
    it('non-DRAFT → 409 VERSION_NOT_DRAFT (re-publish PUBLISHED, publish ARCHIVED)', async () => {
      const { token, version } = await makePublishable();
      expect((await publish(token, version._id)).status).toBe(200);
      const again = await publish(token, version._id);
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe('VERSION_NOT_DRAFT');
      await WorkflowVersion.updateOne({ _id: version._id }, { $set: { status: 'ARCHIVED' } });
      expect((await publish(token, version._id)).status).toBe(409);
    });

    it('401 unauth; 403 OPERATOR; 404 cross-tenant/nonexistent; 403 suspended; 400 bad id', async () => {
      const { token, version } = await makePublishable();
      const op = await makeTenant('OPERATOR');
      const other = await makeTenant();

      expect((await request(app).post(publishPath(version._id))).status).toBe(401);
      expect((await publish(op.token, op.version._id)).status).toBe(403);
      expect((await publish(other.token, version._id)).status).toBe(404);
      expect((await publish(token, new Types.ObjectId())).status).toBe(404);
      expect((await request(app).post('/api/v1/workflowversions/bad-id/publish').set(auth(token))).status).toBe(400);
      expect((await publish(token, version._id)).status).toBe(200);

      const sus = await makePublishable();
      await Organization.updateOne({ _id: sus.org._id }, { $set: { status: 'suspended' } });
      expect((await publish(sus.token, sus.version._id)).status).toBe(403);
    });

    it('published version becomes immutable: step mutations → 409', async () => {
      const { token, version } = await makePublishable();
      await publish(token, version._id);
      const res = await request(app)
        .patch(`/api/v1/workflowversions/${version._id}/steps/alpha`)
        .set(auth(token))
        .send({ name: 'Nope' });
      expect(res.status).toBe(409);
    });
  });

  describe('concurrency', () => {
    it('two concurrent publishes → one 200, one 409; pointer set once', async () => {
      const { token, version, workflow } = await makePublishable();
      const [r1, r2] = await Promise.all([publish(token, version._id), publish(token, version._id)]);
      expect([r1.status, r2.status].sort()).toEqual([200, 409]);
      const persisted = await WorkflowVersion.findById(version._id);
      expect(persisted?.status).toBe('PUBLISHED');
      const wf = await Workflow.findById(workflow._id);
      expect(String(wf?.activeVersionId)).toBe(String(version._id));
    });

    it('publish vs step update race → coherent outcome', async () => {
      const { token, version } = await makePublishable();
      const [pubRes, patchRes] = await Promise.all([
        publish(token, version._id),
        request(app)
          .patch(`/api/v1/workflowversions/${version._id}/steps/alpha`)
          .set(auth(token))
          .send({ name: 'Racy Name' }),
      ]);
      // serializations: patch-first → publish sees new name (200,200);
      // publish-first → patch gets 409 VERSION_NOT_DRAFT
      const persisted = await WorkflowVersion.findById(version._id);
      if (pubRes.status === 200) {
        expect(persisted?.status).toBe('PUBLISHED');
        if (patchRes.status === 200) {
          expect(persisted?.steps.find((s) => s.key === 'alpha')?.name).toBe('Racy Name');
        } else {
          expect(patchRes.status).toBe(409);
          expect(persisted?.steps.find((s) => s.key === 'alpha')?.name).toBe('Step alpha');
        }
      } else {
        expect(pubRes.status).toBe(409);
        expect(persisted?.status).toBe('DRAFT');
      }
    });

    it('publish vs step add race → coherent (add either lands pre-publish or fails 409)', async () => {
      const { token, version } = await makePublishable();
      const [pubRes, addRes] = await Promise.all([
        publish(token, version._id),
        addStep(token, version._id, validStep('late', { estimatedDurationSec: 60 })),
      ]);
      const persisted = await WorkflowVersion.findById(version._id);
      if (pubRes.status === 200) {
        expect(persisted?.status).toBe('PUBLISHED');
        // 'late' may or may not be included depending on serialization
        if (addRes.status === 201) {
          expect(persisted?.steps.some((s) => s.key === 'late')).toBe(true);
        } else {
          expect(addRes.status).toBe(409);
        }
      } else {
        expect(persisted?.status).toBe('DRAFT');
      }
    });
  });
});
