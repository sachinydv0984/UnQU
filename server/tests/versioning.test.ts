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
import { ProcessLog } from '../src/models/processLog.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeUser() {
  seq += 1;
  return User.create({
    name: `User ${seq}`,
    email: `ver${seq}@example.com`,
    passwordHash: hashPassword('password-123'),
  });
}

async function makeTenant(role: 'ORG_ADMIN' | 'OPERATOR' = 'ORG_ADMIN') {
  seq += 1;
  const user = await makeUser();
  const org = await Organization.create({ name: `Org ${seq}`, slug: `ver-org-${seq}` });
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
const versionsPath = (workflowId: Types.ObjectId) => `/api/v1/workflows/${workflowId}/versions`;
const activatePath = (workflowId: Types.ObjectId) => `/api/v1/workflows/${workflowId}/activate`;
const stepsPath = (versionId: Types.ObjectId) => `/api/v1/workflowversions/${versionId}/steps`;

const validStep = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  name: `Step ${key}`,
  estimatedDurationSec: 300,
  ...extra,
});

async function addStep(token: string, versionId: Types.ObjectId, body: unknown) {
  return request(app).post(stepsPath(versionId)).set(auth(token)).send(body as object);
}
async function publish(token: string, versionId: Types.ObjectId) {
  return request(app).post(`/api/v1/workflowversions/${versionId}/publish`).set(auth(token));
}
async function createVersion(token: string, workflowId: Types.ObjectId, body: unknown = {}) {
  return request(app).post(versionsPath(workflowId)).set(auth(token)).send(body as object);
}
async function activate(token: string, workflowId: Types.ObjectId, body?: unknown) {
  const req = request(app).post(activatePath(workflowId)).set(auth(token));
  return body === undefined ? req : req.send(body as object);
}

/** Seed v1 with two valid steps and publish it; returns tenant + published v1. */
async function makePublishedV1() {
  const t = await makeTenant();
  await addStep(t.token, t.version._id, validStep('alpha'));
  await addStep(t.token, t.version._id, validStep('beta', { estimatedDurationSec: 60 }));
  const pub = await publish(t.token, t.version._id);
  expect(pub.status).toBe(200);
  return t;
}

describe('workflow versioning (UNQU-312)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  describe('draft cloning', () => {
    it('clones latest DRAFT steps into v2; source unchanged; fields preserved', async () => {
      const { token, workflow, version } = await makeTenant();
      await addStep(token, version._id, validStep('alpha', { estimatedDurationSec: 120 }));
      await addStep(token, version._id, validStep('beta', { enabled: false }));

      const res = await createVersion(token, workflow._id);
      expect(res.status).toBe(201);
      const v2 = res.body.data.version;
      expect(v2.versionNumber).toBe(2);
      expect(v2.status).toBe('DRAFT');
      expect(v2.id).not.toBe(String(version._id));
      expect(v2.steps).toHaveLength(2);
      expect(v2.steps.map((s: { key: string }) => s.key)).toEqual(['alpha', 'beta']);
      const beta = v2.steps.find((s: { key: string }) => s.key === 'beta');
      expect(beta).toMatchObject({ enabled: false, estimatedDurationSec: 300, position: 1 });

      // source untouched
      const src = await WorkflowVersion.findById(version._id);
      expect(src?.steps).toHaveLength(2);
      expect(src?.status).toBe('DRAFT');

      // clone is independently mutable
      const patch = await request(app)
        .patch(`/api/v1/workflowversions/${v2.id}/steps/alpha`)
        .set(auth(token))
        .send({ name: 'Alpha Edited' });
      expect(patch.status).toBe(200);
      const srcAfter = await WorkflowVersion.findById(version._id);
      expect(srcAfter?.steps.find((s) => s.key === 'alpha')?.name).toBe('Step alpha');
    });

    it('defaults clone source to activeVersionId (live config) after publish', async () => {
      const { token, workflow } = await makePublishedV1();
      // v1 published → activeVersionId = v1; new draft should copy v1's steps
      const res = await createVersion(token, workflow._id);
      expect(res.status).toBe(201);
      const v2 = res.body.data.version;
      expect(v2.versionNumber).toBe(2);
      expect(v2.steps.map((s: { key: string }) => s.key)).toEqual(['alpha', 'beta']);
    });

    it('explicit sourceVersionId clones that version (e.g. older PUBLISHED)', async () => {
      const { token, workflow, version: v1 } = await makePublishedV1();
      // build+publish v2 with different steps
      const c2 = await createVersion(token, workflow._id);
      const v2id = c2.body.data.version.id as string;
      await addStep(token, new Types.ObjectId(v2id), validStep('gamma'));
      await publish(token, new Types.ObjectId(v2id));
      // now clone explicitly from v1 (the older published)
      const res = await createVersion(token, workflow._id, { sourceVersionId: String(v1._id) });
      expect(res.status).toBe(201);
      expect(res.body.data.version.versionNumber).toBe(3);
      expect(res.body.data.version.steps.map((s: { key: string }) => s.key)).toEqual(['alpha', 'beta']);
    });

    it('rejects sourceVersionId from another workflow → 404; bad body → 400; security chain', async () => {
      const { token, workflow, version } = await makePublishedV1();
      const other = await makeTenant();
      const op = await makeTenant('OPERATOR');

      expect((await request(app).post(versionsPath(workflow._id))).status).toBe(401);
      expect((await createVersion(op.token, op.workflow._id)).status).toBe(403);
      expect((await createVersion(other.token, workflow._id)).status).toBe(404);
      expect((await createVersion(token, new Types.ObjectId())).status).toBe(404);
      // sourceVersionId belonging to a different workflow
      expect(
        (await createVersion(token, workflow._id, { sourceVersionId: String(other.version._id) })).status,
      ).toBe(404);
      // malformed body
      expect((await createVersion(token, workflow._id, { bogus: 1 })).status).toBe(400);
      expect((await createVersion(token, workflow._id, { sourceVersionId: 'bad' })).status).toBe(400);
      void version;
    });

    it('concurrent clones produce unique versionNumbers (no duplicates)', async () => {
      const { token, workflow, version } = await makeTenant();
      await addStep(token, version._id, validStep('alpha'));
      const [r1, r2, r3] = await Promise.all([
        createVersion(token, workflow._id),
        createVersion(token, workflow._id),
        createVersion(token, workflow._id),
      ]);
      const statuses = [r1.status, r2.status, r3.status].sort();
      // all succeed with distinct numbers, or some hit the unique-index 409
      const docs = await WorkflowVersion.find({ workflowId: workflow._id }).sort({ versionNumber: 1 });
      const numbers = docs.map((d) => d.versionNumber);
      expect(new Set(numbers).size).toBe(numbers.length);
      expect(numbers).toContain(1);
      expect(statuses.every((s) => s === 201 || s === 409)).toBe(true);
      expect(docs.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe('immutability (PUBLISHED/ARCHIVED cannot mutate)', () => {
    it('all four step-mutation endpoints reject PUBLISHED version with 409', async () => {
      const { token, version } = await makePublishedV1();
      expect((await addStep(token, version._id, validStep('new'))).status).toBe(409);
      const patch = await request(app)
        .patch(`/api/v1/workflowversions/${version._id}/steps/alpha`)
        .set(auth(token))
        .send({ name: 'X' });
      expect(patch.status).toBe(409);
      const del = await request(app).delete(`/api/v1/workflowversions/${version._id}/steps/alpha`).set(auth(token));
      expect(del.status).toBe(409);
      const ord = await request(app)
        .put(`/api/v1/workflowversions/${version._id}/steps/order`)
        .set(auth(token))
        .send({ orderedKeys: ['beta', 'alpha'] });
      expect(ord.status).toBe(409);
      // steps unchanged
      const persisted = await WorkflowVersion.findById(version._id);
      expect(persisted?.steps.map((s) => s.key)).toEqual(['alpha', 'beta']);
    });
  });

  describe('activation & rollback', () => {
    it('activate {versionId} re-points pointer to PUBLISHED version; rollback restores older', async () => {
      const { token, workflow, version: v1 } = await makePublishedV1();
      // v1 published → pointer already v1
      let wf = await Workflow.findById(workflow._id);
      expect(String(wf?.activeVersionId)).toBe(String(v1._id));

      // clone → edit → publish v2 → pointer moves to v2
      const c2 = await createVersion(token, workflow._id);
      const v2id = new Types.ObjectId(c2.body.data.version.id as string);
      await addStep(token, v2id, validStep('gamma'));
      await publish(token, v2id);
      wf = await Workflow.findById(workflow._id);
      expect(String(wf?.activeVersionId)).toBe(String(v2id));

      // rollback: activate {versionId: v1} → pointer back to v1; versions unchanged
      const rb = await activate(token, workflow._id, { versionId: String(v1._id) });
      expect(rb.status).toBe(200);
      expect(rb.body.data.workflow.activeVersionId).toBe(String(v1._id));
      const v1doc = await WorkflowVersion.findById(v1._id);
      const v2doc = await WorkflowVersion.findById(v2id);
      expect(v1doc?.status).toBe('PUBLISHED');
      expect(v2doc?.status).toBe('PUBLISHED'); // rollback does NOT change version state
      expect(v1doc?.steps.map((s) => s.key)).toEqual(['alpha', 'beta']);
    });

    it('rejects DRAFT target (409 VERSION_NOT_PUBLISHED), cross-workflow/cross-tenant (404), archived workflow (409)', async () => {
      const { token, workflow, version: v1 } = await makePublishedV1();
      const draft = await createVersion(token, workflow._id); // v2 DRAFT
      const draftId = draft.body.data.version.id as string;

      const notPub = await activate(token, workflow._id, { versionId: draftId });
      expect(notPub.status).toBe(409);
      expect(notPub.body.error.code).toBe('VERSION_NOT_PUBLISHED');

      const other = await makeTenant();
      expect((await activate(other.token, workflow._id, { versionId: draftId })).status).toBe(404);
      expect((await activate(token, workflow._id, { versionId: String(other.version._id) })).status).toBe(404);
      expect((await activate(token, new Types.ObjectId(), { versionId: draftId })).status).toBe(404);

      // archived workflow rejects pointer change
      await Workflow.updateOne({ _id: workflow._id }, { $set: { status: 'archived' } });
      const arch = await activate(token, workflow._id, { versionId: String(v1._id) });
      expect(arch.status).toBe(409);
      expect(arch.body.error.code).toBe('WORKFLOW_ARCHIVED');
    });

    it('legacy activate (no body) still performs draft→active; bad body → 400; security', async () => {
      const { token, workflow } = await makeTenant();
      const op = await makeTenant('OPERATOR');
      const other = await makeTenant();

      expect((await request(app).post(activatePath(workflow._id))).status).toBe(401);
      expect((await activate(op.token, op.workflow._id)).status).toBe(403);
      expect((await activate(other.token, workflow._id)).status).toBe(404);
      expect((await activate(token, workflow._id, { versionId: 'bad' })).status).toBe(400);
      expect((await activate(token, workflow._id, { bogus: 1 })).status).toBe(400);

      const res = await activate(token, workflow._id);
      expect(res.status).toBe(200);
      expect(res.body.data.workflow.status).toBe('active');
    });

    it('concurrent activates of different versions → coherent single pointer', async () => {
      const { token, workflow, version: v1 } = await makePublishedV1();
      const c2 = await createVersion(token, workflow._id);
      const v2id = new Types.ObjectId(c2.body.data.version.id as string);
      await publish(token, v2id); // publish sets pointer=v2

      const [r1, r2] = await Promise.all([
        activate(token, workflow._id, { versionId: String(v1._id) }),
        activate(token, workflow._id, { versionId: String(v2id) }),
      ]);
      expect([r1.status, r2.status].sort()).toEqual([200, 200]);
      const wf = await Workflow.findById(workflow._id);
      // final pointer is exactly one of the two valid targets
      expect([String(v1._id), String(v2id)]).toContain(String(wf?.activeVersionId));
    });
  });

  describe('A-17 publish/rollback ProcessLog coverage (UNQU-414)', () => {
    it('publish writes exactly one workflow.publish log with transition metadata', async () => {
      const t = await makeTenant();
      await addStep(t.token, t.version._id, validStep('alpha'));
      expect((await publish(t.token, t.version._id)).status).toBe(200);

      const logs = await ProcessLog.find({ action: 'workflow.publish' }).lean();
      expect(logs).toHaveLength(1);
      const l = logs[0];
      expect(String(l.organizationId)).toBe(String(t.org._id));
      expect(String(l.eventId)).toBe(String(t.event._id));
      expect(String(l.workflowId)).toBe(String(t.workflow._id));
      expect(String(l.workflowVersionId)).toBe(String(t.version._id));
      expect(l.actorType).toBe('USER');
      expect(String(l.actorId)).toBe(String(t.user._id));
      expect(l.metadata).toMatchObject({
        fromStatus: 'DRAFT',
        toStatus: 'PUBLISHED',
        versionNumber: 1,
        previousActiveVersionId: null,
      });
    });

    it('second publish logs previousActiveVersionId; activate rollback logs pointer change', async () => {
      const t = await makePublishedV1();
      // publish v2
      const cv = await createVersion(t.token, t.workflow._id);
      const v2id = cv.body.data.version.id as string;
      await addStep(t.token, v2id as never, validStep('gamma'));
      expect((await publish(t.token, v2id as never)).status).toBe(200);

      const pubs = await ProcessLog.find({ action: 'workflow.publish' }).sort({ occurredAt: 1 }).lean();
      expect(pubs).toHaveLength(2);
      expect((pubs[1].metadata as Record<string, unknown>).previousActiveVersionId).toBe(String(t.version._id));

      // rollback: activate v1 while v2 is active
      const rb = await activate(t.token, t.workflow._id, { versionId: String(t.version._id) });
      expect(rb.status).toBe(200);
      const act = await ProcessLog.findOne({ action: 'workflow.activate' }).lean();
      expect(act).toBeTruthy();
      expect(String(act!.workflowVersionId)).toBe(String(t.version._id));
      expect((act!.metadata as Record<string, unknown>).previousActiveVersionId).toBe(v2id);
      expect((act!.metadata as Record<string, unknown>).kind).toBe('rollback');
      expect(String(act!.actorId)).toBe(String(t.user._id));

      // re-activate same version → still logged, kind 'activate'
      await activate(t.token, t.workflow._id, { versionId: String(t.version._id) });
      const acts = await ProcessLog.find({ action: 'workflow.activate' }).lean();
      expect(acts).toHaveLength(2);
      expect((acts[1].metadata as Record<string, unknown>).kind).toBe('activate');
    });

    it('failed publish/activate writes NO ProcessLog', async () => {
      const t = await makeTenant();
      // publish with invalid steps → 400, no log
      const bad = await publish(t.token, t.version._id);
      expect(bad.status).toBe(400);
      expect(await ProcessLog.countDocuments({ action: 'workflow.publish' })).toBe(0);

      // cross-tenant publish → 404, no log
      const other = await makeTenant();
      await addStep(other.token, other.version._id, validStep('x'));
      await publish(other.token, other.version._id);
      const xt = await request(app).post(`/api/v1/workflowversions/${other.version._id}/publish`).set(auth(t.token));
      expect(xt.status).toBe(404);
      expect(await ProcessLog.countDocuments({ action: 'workflow.publish', organizationId: other.org._id })).toBe(1); // only own

      // activate non-published version → 409, no log
      const t2 = await makeTenant();
      await addStep(t2.token, t2.version._id, validStep('a'));
      const act = await activate(t2.token, t2.workflow._id, { versionId: String(t2.version._id) });
      expect(act.status).toBe(409);
      expect(await ProcessLog.countDocuments({ action: 'workflow.activate' })).toBe(0);

      // archived workflow → 409, no log (activate status first: draft→active→archived)
      const t3 = await makePublishedV1();
      await request(app).post(`/api/v1/workflows/${t3.workflow._id}/activate`).set(auth(t3.token));
      await request(app).post(`/api/v1/workflows/${t3.workflow._id}/archive`).set(auth(t3.token));
      const arch = await activate(t3.token, t3.workflow._id, { versionId: String(t3.version._id) });
      expect(arch.status).toBe(409);
      expect(await ProcessLog.countDocuments({ action: 'workflow.activate' })).toBe(0);
    });
  });
});
