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
    name: `User ${seq}`,
    email: `wfv${seq}@example.com`,
    passwordHash: hashPassword('password-123'),
  });
}

async function makeTenant(role: 'ORG_ADMIN' | 'OPERATOR' = 'ORG_ADMIN') {
  seq += 1;
  const user = await makeUser();
  const org = await Organization.create({ name: `Org ${seq}`, slug: `wfv-org-${seq}` });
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
const stepsPath = (versionId: string | Types.ObjectId) =>
  `/api/v1/workflowversions/${versionId}/steps`;

const validStep = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  name: `Step ${key}`,
  estimatedDurationSec: 300,
  ...extra,
});

async function addStep(token: string, versionId: Types.ObjectId, body: unknown) {
  return request(app).post(stepsPath(versionId)).set(auth(token)).send(body as object);
}

const stepPath = (versionId: Types.ObjectId, stepKey: string) =>
  `/api/v1/workflowversions/${versionId}/steps/${stepKey}`;

async function patchStep(token: string, versionId: Types.ObjectId, stepKey: string, body: unknown) {
  return request(app).patch(stepPath(versionId, stepKey)).set(auth(token)).send(body as object);
}

async function deleteStep(token: string, versionId: Types.ObjectId, stepKey: string) {
  return request(app).delete(stepPath(versionId, stepKey)).set(auth(token));
}

const orderPath = (versionId: Types.ObjectId) =>
  `/api/v1/workflowversions/${versionId}/steps/order`;

async function putOrder(token: string, versionId: Types.ObjectId, orderedKeys: unknown) {
  return request(app).put(orderPath(versionId)).set(auth(token)).send({ orderedKeys } as object);
}

/** Seed a DRAFT version with two steps for update tests. */
async function makeVersionWithSteps() {
  const t = await makeTenant();
  await addStep(t.token, t.version._id, validStep('alpha', { estimatedDurationSec: 100 }));
  await addStep(t.token, t.version._id, validStep('beta', { estimatedDurationSec: 200, enabled: false }));
  return t;
}

describe('workflow version steps — add (UNQU-304)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  describe('functional', () => {
    it('adds a step to a DRAFT version; position 0; defaults applied', async () => {
      const { token, version } = await makeTenant();
      const res = await addStep(token, version._id, validStep('registration'));
      expect(res.status).toBe(201);
      const v = res.body.data.version;
      expect(v.id).toBe(String(version._id));
      expect(v.status).toBe('DRAFT');
      expect(v.steps).toHaveLength(1);
      expect(v.steps[0]).toMatchObject({
        key: 'registration',
        name: 'Step registration',
        position: 0,
        estimatedDurationSec: 300,
        enabled: true,
        counterIds: [],
      });
    });

    it('assigns max(existing positions)+1 and preserves existing steps', async () => {
      const { token, version, org, workflow } = await makeTenant();
      // Seed steps with a gap (positions 0 and 5) directly.
      await WorkflowVersion.updateOne(
        { _id: version._id },
        {
          $set: {
            steps: [
              { key: 'a', name: 'A', position: 0, estimatedDurationSec: 10, enabled: true, counterIds: [] },
              { key: 'b', name: 'B', position: 5, estimatedDurationSec: 20, enabled: false, counterIds: [] },
            ],
          },
        },
      );
      const res = await addStep(token, version._id, validStep('c', { estimatedDurationSec: 0 }));
      expect(res.status).toBe(201);
      const steps = res.body.data.version.steps;
      expect(steps.map((s: { key: string }) => s.key)).toEqual(['a', 'b', 'c']);
      expect(steps[2].position).toBe(6); // max(0,5)+1 — gap preserved, not compacted
      expect(steps[1].enabled).toBe(false); // untouched
      void org; void workflow;
    });

    it('accepts counterIds referencing real same-event counters (UNQU-309)', async () => {
      const { token, version, org, event } = await makeTenant();
      const counter = await Counter.create({
        organizationId: org._id, eventId: event._id, name: 'Desk', code: 'D1',
        status: 'active', stepKeys: [],
      });
      const res = await addStep(token, version._id, validStep('desk', { counterIds: [String(counter._id)] }));
      expect(res.status).toBe(201);
      expect(res.body.data.version.steps[0].counterIds).toEqual([String(counter._id)]);
    });

    it('rejects invalid input: missing fields, bad types, negative/fractional duration, bad ObjectIds, unknown + protected props', async () => {
      const { token, version } = await makeTenant();
      const bad = [
        {},
        { key: 'x' },
        validStep('x', { name: '' }),
        validStep('x', { estimatedDurationSec: -1 }),
        validStep('x', { estimatedDurationSec: 1.5 }),
        validStep('x', { estimatedDurationSec: '300' }),
        validStep('x', { enabled: 'yes' }),
        validStep('x', { counterIds: ['not-an-objectid'] }),
        validStep('x', { position: 99 }),
        validStep('x', { organizationId: String(new Types.ObjectId()) }),
        validStep('x', { workflowId: String(new Types.ObjectId()) }),
        validStep('x', { status: 'PUBLISHED' }),
        validStep('bad key!'),
        validStep('x'.repeat(65)),
      ];
      for (const body of bad) {
        const res = await addStep(token, version._id, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
      }
      const persisted = await WorkflowVersion.findById(version._id);
      expect(persisted?.steps).toHaveLength(0);
    });
  });

  describe('authorization & tenant isolation', () => {
    it('401 unauthenticated; 403 OPERATOR; 404 nonexistent/cross-tenant; uniform errors', async () => {
      const { token, version } = await makeTenant();
      const op = await makeTenant('OPERATOR');
      const other = await makeTenant();

      expect((await request(app).post(stepsPath(version._id)).send(validStep('x'))).status).toBe(401);
      expect((await addStep(op.token, op.version._id, validStep('x'))).status).toBe(403);
      expect((await addStep(other.token, version._id, validStep('x'))).status).toBe(404);
      expect((await addStep(token, new Types.ObjectId(), validStep('x'))).status).toBe(404);
      expect((await addStep(token, version._id, validStep('x'))).status).toBe(201);
    });

    it('malformed versionId → 400', async () => {
      const { token } = await makeTenant();
      const res = await request(app)
        .post('/api/v1/workflowversions/bad-id/steps')
        .set(auth(token))
        .send(validStep('x'));
      expect(res.status).toBe(400);
    });

    it('non-DRAFT versions reject mutation with 409 VERSION_NOT_DRAFT', async () => {
      const { token, version } = await makeTenant();
      for (const status of ['PUBLISHED', 'ARCHIVED'] as const) {
        await WorkflowVersion.updateOne({ _id: version._id }, { $set: { status } });
        const res = await addStep(token, version._id, validStep(`k-${status}`));
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('VERSION_NOT_DRAFT');
      }
    });
  });

  describe('concurrency & data integrity', () => {
    it('concurrent same-key adds: exactly one succeeds, others 409 STEP_KEY_TAKEN', async () => {
      const { token, version } = await makeTenant();
      const results = await Promise.all(
        Array.from({ length: 5 }, () => addStep(token, version._id, validStep('same-key'))),
      );
      const codes = results.map((r) => r.status).sort();
      expect(codes).toEqual([201, 409, 409, 409, 409]);
      const losers = results.filter((r) => r.status === 409);
      expect(losers.every((r) => r.body.error.code === 'STEP_KEY_TAKEN')).toBe(true);
      const persisted = await WorkflowVersion.findById(version._id);
      expect(persisted?.steps.filter((s) => s.key === 'same-key')).toHaveLength(1);
    });

    it('concurrent distinct-key adds: all succeed, no lost updates, unique sequential positions', async () => {
      const { token, version } = await makeTenant();
      const keys = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6'];
      const results = await Promise.all(
        keys.map((k) => addStep(token, version._id, validStep(k))),
      );
      expect(results.every((r) => r.status === 201)).toBe(true);
      const persisted = await WorkflowVersion.findById(version._id);
      const steps = persisted!.steps;
      expect(steps).toHaveLength(6);
      expect(new Set(steps.map((s) => s.key)).size).toBe(6);
      const positions = steps.map((s) => s.position).sort((a, b) => a - b);
      expect(new Set(positions).size).toBe(6);
      expect(positions).toEqual([0, 1, 2, 3, 4, 5]);
      // array order matches ascending position
      expect(steps.map((s) => s.position)).toEqual([...steps.map((s) => s.position)].sort((a, b) => a - b));
    });

    it('version status/versionNumber/workflow fields unchanged after adds', async () => {
      const { token, version, workflow, org } = await makeTenant();
      await addStep(token, version._id, validStep('one'));
      await addStep(token, version._id, validStep('two'));
      const v = await WorkflowVersion.findById(version._id);
      expect(v?.status).toBe('DRAFT');
      expect(v?.versionNumber).toBe(1);
      expect(String(v?.workflowId)).toBe(String(workflow._id));
      expect(String(v?.organizationId)).toBe(String(org._id));
      const w = await Workflow.findById(workflow._id);
      expect(w?.status).toBe('draft');
      expect(w?.activeVersionId).toBeUndefined();
    });

    it('duplicate key rejected with 409 STEP_KEY_TAKEN (sequential)', async () => {
      const { token, version } = await makeTenant();
      expect((await addStep(token, version._id, validStep('dup'))).status).toBe(201);
      const res = await addStep(token, version._id, validStep('dup', { name: 'Different' }));
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('STEP_KEY_TAKEN');
    });
  });

  describe('update step (UNQU-305)', () => {
    describe('functional', () => {
      it('updates each mutable field and preserves omitted fields', async () => {
        const { token, version, org, event } = await makeVersionWithSteps();
        let res = await patchStep(token, version._id, 'alpha', { name: 'Alpha v2' });
        expect(res.status).toBe(200);
        let step = res.body.data.version.steps.find((s: { key: string }) => s.key === 'alpha');
        expect(step).toMatchObject({ name: 'Alpha v2', position: 0, estimatedDurationSec: 100, enabled: true });

        res = await patchStep(token, version._id, 'alpha', { estimatedDurationSec: 0, enabled: false });
        step = res.body.data.version.steps.find((s: { key: string }) => s.key === 'alpha');
        // explicit 0 and false honored; name preserved
        expect(step).toMatchObject({ name: 'Alpha v2', estimatedDurationSec: 0, enabled: false });

        const counter = await Counter.create({
          organizationId: org._id, eventId: event._id, name: 'Desk', code: 'D1',
          status: 'active', stepKeys: [],
        });
        res = await patchStep(token, version._id, 'alpha', { counterIds: [String(counter._id)] });
        step = res.body.data.version.steps.find((s: { key: string }) => s.key === 'alpha');
        expect(step.counterIds).toEqual([String(counter._id)]);
        // other step untouched
        const beta = res.body.data.version.steps.find((s: { key: string }) => s.key === 'beta');
        expect(beta).toMatchObject({ name: 'Step beta', position: 1, estimatedDurationSec: 200, enabled: false });
      });

      it('returns the complete persisted version, not request-echoed data', async () => {
        const { token, version } = await makeVersionWithSteps();
        const res = await patchStep(token, version._id, 'beta', { name: 'Beta X' });
        expect(res.status).toBe(200);
        const v = res.body.data.version;
        expect(v.steps).toHaveLength(2);
        const persisted = await WorkflowVersion.findById(version._id);
        expect(v.steps).toEqual(
          persisted!.steps.map((s) => ({
            key: s.key, name: s.name, position: s.position,
            estimatedDurationSec: s.estimatedDurationSec, enabled: s.enabled,
            counterIds: s.counterIds.map(String),
          })),
        );
      });

      it('enable/disable roundtrip: explicit true/false honored, omitted preserved (UNQU-310)', async () => {
        const { token, version } = await makeVersionWithSteps(); // alpha enabled:true, beta enabled:false
        // disable alpha
        let res = await patchStep(token, version._id, 'alpha', { enabled: false });
        expect(res.status).toBe(200);
        expect(res.body.data.version.steps.find((s: {key:string})=>s.key==='alpha').enabled).toBe(false);
        // re-enable alpha; beta untouched
        res = await patchStep(token, version._id, 'alpha', { enabled: true });
        const steps = res.body.data.version.steps;
        expect(steps.find((s: {key:string})=>s.key==='alpha').enabled).toBe(true);
        expect(steps.find((s: {key:string})=>s.key==='beta').enabled).toBe(false);
        // omitted enabled on unrelated update stays as persisted
        res = await patchStep(token, version._id, 'beta', { name: 'Beta Still Disabled' });
        expect(res.body.data.version.steps.find((s: {key:string})=>s.key==='beta').enabled).toBe(false);
        // invalid type rejected
        expect((await patchStep(token, version._id, 'alpha', { enabled: 'yes' })).status).toBe(400);
      });

      it('no-op PATCH returns 200 with unchanged step data; retry is idempotent', async () => {
        const { token, version } = await makeVersionWithSteps();
        const body = { name: 'Step alpha' }; // same as seeded
        const r1 = await patchStep(token, version._id, 'alpha', body);
        const r2 = await patchStep(token, version._id, 'alpha', body);
        expect(r1.status).toBe(200);
        expect(r2.status).toBe(200);
        const step = r2.body.data.version.steps.find((s: { key: string }) => s.key === 'alpha');
        expect(step.name).toBe('Step alpha');
        const persisted = await WorkflowVersion.findById(version._id);
        expect(persisted?.steps).toHaveLength(2); // no duplication/corruption
      });
    });

    describe('validation', () => {
      it('rejects empty body, unknown/immutable fields, bad types, bad ids', async () => {
        const { token, version } = await makeVersionWithSteps();
        const bad = [
          {},
          { key: 'other' },
          { position: 5 },
          { name: 'X', status: 'PUBLISHED' },
          { name: 'X', organizationId: String(new Types.ObjectId()) },
          { name: '' },
          { name: 'x'.repeat(121) },
          { estimatedDurationSec: -1 },
          { estimatedDurationSec: 2.5 },
          { estimatedDurationSec: '10' },
          { enabled: 'yes' },
          { counterIds: ['bad-id'] },
          { counterIds: Array.from({ length: 51 }, () => String(new Types.ObjectId())) },
        ];
        for (const body of bad) {
          const res = await patchStep(token, version._id, 'alpha', body);
          expect(res.status, JSON.stringify(body)).toBe(400);
        }
        const persisted = await WorkflowVersion.findById(version._id);
        expect(persisted?.steps.find((s) => s.key === 'alpha')?.name).toBe('Step alpha');
      });

      it('invalid versionId / stepKey → 400; missing step → 404 STEP_NOT_FOUND', async () => {
        const { token, version } = await makeVersionWithSteps();
        expect((await patchStep(token, version._id, 'no-such-step', { name: 'X' })).status).toBe(404);
        const res404 = await patchStep(token, version._id, 'no-such-step', { name: 'X' });
        expect(res404.body.error.code).toBe('STEP_NOT_FOUND');
        const badVid = await request(app)
          .patch(`/api/v1/workflowversions/bad-id/steps/alpha`)
          .set(auth(token))
          .send({ name: 'X' });
        expect(badVid.status).toBe(400);
        const badKey = await request(app)
          .patch(`/api/v1/workflowversions/${version._id}/steps/bad%20key!`)
          .set(auth(token))
          .send({ name: 'X' });
        expect(badKey.status).toBe(400);
      });
    });

    describe('lifecycle & security', () => {
      it('PUBLISHED/ARCHIVED versions reject with 409 VERSION_NOT_DRAFT', async () => {
        const { token, version } = await makeVersionWithSteps();
        for (const status of ['PUBLISHED', 'ARCHIVED'] as const) {
          await WorkflowVersion.updateOne({ _id: version._id }, { $set: { status } });
          const res = await patchStep(token, version._id, 'alpha', { name: 'Nope' });
          expect(res.status).toBe(409);
          expect(res.body.error.code).toBe('VERSION_NOT_DRAFT');
        }
      });

      it('401 unauthenticated; 403 OPERATOR; 404 cross-tenant/nonexistent; 403 suspended org', async () => {
        const { token, version } = await makeVersionWithSteps();
        const op = await makeTenant('OPERATOR');
        const other = await makeTenant();

        expect(
          (await request(app).patch(stepPath(version._id, 'alpha')).send({ name: 'X' })).status,
        ).toBe(401);
        const opRes = await patchStep(op.token, op.version._id, 'alpha', { name: 'X' });
        expect(opRes.status).toBe(403);
        expect((await patchStep(other.token, version._id, 'alpha', { name: 'X' })).status).toBe(404);
        expect((await patchStep(token, new Types.ObjectId(), 'alpha', { name: 'X' })).status).toBe(404);
        expect((await patchStep(token, version._id, 'alpha', { name: 'OK' })).status).toBe(200);

        // suspended org → 403 via shared tenant middleware
        const sus = await makeVersionWithSteps();
        await Organization.updateOne({ _id: sus.org._id }, { $set: { status: 'suspended' } });
        expect((await patchStep(sus.token, sus.version._id, 'alpha', { name: 'X' })).status).toBe(403);
      });
    });

    describe('concurrency', () => {
      it('concurrent updates to different fields on same step both survive', async () => {
        const { token, version } = await makeVersionWithSteps();
        const [r1, r2] = await Promise.all([
          patchStep(token, version._id, 'alpha', { name: 'Name New' }),
          patchStep(token, version._id, 'alpha', { enabled: false }),
        ]);
        expect([r1.status, r2.status].sort()).toEqual([200, 200]);
        const persisted = await WorkflowVersion.findById(version._id);
        const step = persisted!.steps.find((s) => s.key === 'alpha');
        expect(step?.name).toBe('Name New');
        expect(step?.enabled).toBe(false);
        expect(step?.position).toBe(0);
      });

      it('concurrent updates to different steps preserve both', async () => {
        const { token, version } = await makeVersionWithSteps();
        const [r1, r2] = await Promise.all([
          patchStep(token, version._id, 'alpha', { estimatedDurationSec: 111 }),
          patchStep(token, version._id, 'beta', { name: 'Beta Renamed' }),
        ]);
        expect([r1.status, r2.status].sort()).toEqual([200, 200]);
        const persisted = await WorkflowVersion.findById(version._id);
        expect(persisted!.steps.find((s) => s.key === 'alpha')?.estimatedDurationSec).toBe(111);
        expect(persisted!.steps.find((s) => s.key === 'beta')?.name).toBe('Beta Renamed');
      });

      it('same-field concurrent updates: last-write-wins, no corruption', async () => {
        const { token, version } = await makeVersionWithSteps();
        const [r1, r2] = await Promise.all([
          patchStep(token, version._id, 'alpha', { name: 'First' }),
          patchStep(token, version._id, 'alpha', { name: 'Second' }),
        ]);
        expect([r1.status, r2.status].sort()).toEqual([200, 200]);
        const persisted = await WorkflowVersion.findById(version._id);
        const names = [r1.body.data.version.steps.find((s: {key:string})=>s.key==='alpha').name,
                       r2.body.data.version.steps.find((s: {key:string})=>s.key==='alpha').name];
        const finalName = persisted!.steps.find((s) => s.key === 'alpha')?.name;
        expect(['First', 'Second']).toContain(finalName);
        expect(names).toContain(finalName); // persisted state equals one of the writes
      });

      it('step update racing lifecycle flip: consistent outcome, no corruption', async () => {
        const { token, version } = await makeVersionWithSteps();
        const [patchRes] = await Promise.all([
          patchStep(token, version._id, 'alpha', { name: 'Racy' }),
          WorkflowVersion.updateOne({ _id: version._id }, { $set: { status: 'PUBLISHED' } }),
        ]);
        expect([200, 409]).toContain(patchRes.status);
        const persisted = await WorkflowVersion.findById(version._id);
        // whichever serialization won, persisted state is coherent
        expect(persisted?.status).toBe('PUBLISHED');
        expect(persisted?.steps).toHaveLength(2);
        if (patchRes.status === 200) {
          expect(persisted!.steps.find((s) => s.key === 'alpha')?.name).toBe('Racy');
        }
      });
    });
  });

  describe('remove step (UNQU-306)', () => {
    describe('functional', () => {
      it('deletes only the target step; remaining steps and positions preserved (gaps kept)', async () => {
        const { token, version } = await makeVersionWithSteps();
        await addStep(token, version._id, validStep('gamma'));
        const res = await deleteStep(token, version._id, 'alpha'); // position 0
        expect(res.status).toBe(200);
        const steps = res.body.data.version.steps;
        expect(steps.map((s: { key: string }) => s.key)).toEqual(['beta', 'gamma']);
        // positions preserved as gaps — no compaction (UNQU-307 owns that)
        expect(steps.map((s: { position: number }) => s.position)).toEqual([1, 2]);
        const persisted = await WorkflowVersion.findById(version._id);
        expect(persisted?.steps).toHaveLength(2);
      });

      it('repeated deletion → 404 STEP_NOT_FOUND; missing version/step covered', async () => {
        const { token, version } = await makeVersionWithSteps();
        expect((await deleteStep(token, version._id, 'alpha')).status).toBe(200);
        const res = await deleteStep(token, version._id, 'alpha');
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('STEP_NOT_FOUND');
        expect((await deleteStep(token, new Types.ObjectId(), 'alpha')).status).toBe(404);
        expect((await deleteStep(token, version._id, 'ghost')).status).toBe(404);
      });

      it('delete last remaining step leaves empty steps array', async () => {
        const { token, version } = await makeTenant();
        await addStep(token, version._id, validStep('only'));
        const res = await deleteStep(token, version._id, 'only');
        expect(res.status).toBe(200);
        expect(res.body.data.version.steps).toEqual([]);
      });
    });

    describe('validation & security', () => {
      it('invalid versionId/stepKey → 400; 401 unauth; 403 OPERATOR; 404 cross-tenant; 403 suspended', async () => {
        const { token, version } = await makeVersionWithSteps();
        const op = await makeTenant('OPERATOR');
        const other = await makeTenant();

        expect((await request(app).delete(stepPath(version._id, 'alpha'))).status).toBe(401);
        expect((await deleteStep(op.token, op.version._id, 'alpha')).status).toBe(403);
        expect((await deleteStep(other.token, version._id, 'alpha')).status).toBe(404);
        expect((await deleteStep(token, version._id, 'alpha')).status).toBe(200);

        const badVid = await request(app)
          .delete('/api/v1/workflowversions/bad-id/steps/alpha')
          .set(auth(token));
        expect(badVid.status).toBe(400);
        const badKey = await request(app)
          .delete(`/api/v1/workflowversions/${version._id}/steps/bad%20key!`)
          .set(auth(token));
        expect(badKey.status).toBe(400);

        const sus = await makeVersionWithSteps();
        await Organization.updateOne({ _id: sus.org._id }, { $set: { status: 'suspended' } });
        expect((await deleteStep(sus.token, sus.version._id, 'alpha')).status).toBe(403);
      });

      it('PUBLISHED/ARCHIVED versions reject with 409 VERSION_NOT_DRAFT', async () => {
        const { token, version } = await makeVersionWithSteps();
        for (const status of ['PUBLISHED', 'ARCHIVED'] as const) {
          await WorkflowVersion.updateOne({ _id: version._id }, { $set: { status } });
          const res = await deleteStep(token, version._id, 'alpha');
          expect(res.status).toBe(409);
          expect(res.body.error.code).toBe('VERSION_NOT_DRAFT');
        }
      });
    });

    describe('concurrency', () => {
      it('two concurrent deletes of same step: exactly one 200, one 404', async () => {
        const { token, version } = await makeVersionWithSteps();
        const [r1, r2] = await Promise.all([
          deleteStep(token, version._id, 'alpha'),
          deleteStep(token, version._id, 'alpha'),
        ]);
        expect([r1.status, r2.status].sort()).toEqual([200, 404]);
        const persisted = await WorkflowVersion.findById(version._id);
        expect(persisted?.steps.map((s) => s.key)).toEqual(['beta']);
      });

      it('concurrent deletes of different steps both succeed', async () => {
        const { token, version } = await makeVersionWithSteps();
        const [r1, r2] = await Promise.all([
          deleteStep(token, version._id, 'alpha'),
          deleteStep(token, version._id, 'beta'),
        ]);
        expect([r1.status, r2.status].sort()).toEqual([200, 200]);
        const persisted = await WorkflowVersion.findById(version._id);
        expect(persisted?.steps).toHaveLength(0);
      });

      it('delete vs update on same step serializes safely', async () => {
        const { token, version } = await makeVersionWithSteps();
        const [delRes, patchRes] = await Promise.all([
          deleteStep(token, version._id, 'alpha'),
          patchStep(token, version._id, 'alpha', { name: 'Zombie' }),
        ]);
        const statuses = [delRes.status, patchRes.status].sort();
        // Both serializations remove alpha: patch-then-delete → [200,200];
        // delete-then-patch → [200,404] (patch finds step gone).
        expect([
          [200, 404],
          [200, 200],
        ]).toContainEqual(statuses);
        const persisted = await WorkflowVersion.findById(version._id);
        expect(persisted?.steps.find((s) => s.key === 'alpha')).toBeUndefined();
        expect(persisted?.steps.map((s) => s.key)).toEqual(['beta']);
      });

      it('delete vs update on different steps both succeed', async () => {
        const { token, version } = await makeVersionWithSteps();
        const [delRes, patchRes] = await Promise.all([
          deleteStep(token, version._id, 'alpha'),
          patchStep(token, version._id, 'beta', { name: 'Beta Kept' }),
        ]);
        expect([delRes.status, patchRes.status].sort()).toEqual([200, 200]);
        const persisted = await WorkflowVersion.findById(version._id);
        expect(persisted?.steps.map((s) => s.key)).toEqual(['beta']);
        expect(persisted?.steps[0].name).toBe('Beta Kept');
      });

      it('delete racing lifecycle flip: coherent outcome', async () => {
        const { token, version } = await makeVersionWithSteps();
        const [delRes] = await Promise.all([
          deleteStep(token, version._id, 'alpha'),
          WorkflowVersion.updateOne({ _id: version._id }, { $set: { status: 'PUBLISHED' } }),
        ]);
        expect([200, 409]).toContain(delRes.status);
        const persisted = await WorkflowVersion.findById(version._id);
        expect(persisted?.status).toBe('PUBLISHED');
        if (delRes.status === 200) {
          expect(persisted?.steps.map((s) => s.key)).toEqual(['beta']);
        } else {
          expect(persisted?.steps).toHaveLength(2);
        }
      });
    });
  });

  describe('reorder steps (UNQU-307)', () => {
    /** Seed three steps: alpha(0), beta(1), gamma(2). */
    async function makeThreeSteps() {
      const t = await makeVersionWithSteps(); // alpha pos0, beta pos1
      await addStep(t.token, t.version._id, validStep('gamma', { estimatedDurationSec: 50 }));
      return t;
    }

    describe('functional', () => {
      it('reorders to arbitrary permutation; positions contiguous 0..n-1; fields preserved', async () => {
        const { token, version } = await makeThreeSteps();
        // customize fields first so preservation is observable
        await patchStep(token, version._id, 'beta', { name: 'Beta Custom', enabled: false });
        const res = await putOrder(token, version._id, ['gamma', 'alpha', 'beta']);
        expect(res.status).toBe(200);
        const steps = res.body.data.version.steps;
        expect(steps.map((s: { key: string }) => s.key)).toEqual(['gamma', 'alpha', 'beta']);
        expect(steps.map((s: { position: number }) => s.position)).toEqual([0, 1, 2]);
        const beta = steps.find((s: { key: string }) => s.key === 'beta');
        expect(beta).toMatchObject({ name: 'Beta Custom', enabled: false, estimatedDurationSec: 200 });
        const gamma = steps.find((s: { key: string }) => s.key === 'gamma');
        expect(gamma.estimatedDurationSec).toBe(50);
      });

      it('normalizes position gaps after deletion', async () => {
        const { token, version } = await makeThreeSteps();
        await deleteStep(token, version._id, 'beta'); // leaves alpha(0), gamma(2)
        let persisted = await WorkflowVersion.findById(version._id);
        expect(persisted?.steps.map((s) => s.position)).toEqual([0, 2]);
        const res = await putOrder(token, version._id, ['gamma', 'alpha']);
        expect(res.status).toBe(200);
        const steps = res.body.data.version.steps;
        expect(steps.map((s: { key: string; position: number }) => [s.key, s.position])).toEqual([
          ['gamma', 0], ['alpha', 1],
        ]);
      });

      it('single-step reorder → position 0; empty steps + [] → 200; non-empty + [] → 409', async () => {
        const { token, version } = await makeTenant();
        // empty version: [] is a valid (empty) permutation
        expect((await putOrder(token, version._id, [])).status).toBe(200);
        await addStep(token, version._id, validStep('solo'));
        expect((await putOrder(token, version._id, ['solo'])).status).toBe(200);
        const res = await putOrder(token, version._id, []);
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('STEP_SET_MISMATCH');
      });

      it('no-op reorder (same order) → 200, data unchanged', async () => {
        const { token, version } = await makeThreeSteps();
        const before = await WorkflowVersion.findById(version._id);
        const res = await putOrder(token, version._id, ['alpha', 'beta', 'gamma']);
        expect(res.status).toBe(200);
        const after = await WorkflowVersion.findById(version._id);
        expect(after?.steps.map((s) => [s.key, s.position])).toEqual(
          before?.steps.map((s) => [s.key, s.position]),
        );
      });

      it('rejects duplicates(400), unknown/missing/partial/extra keys(409 STEP_SET_MISMATCH), malformed(400)', async () => {
        const { token, version } = await makeThreeSteps();
        expect((await putOrder(token, version._id, ['alpha', 'alpha', 'beta'])).status).toBe(400);
        expect((await putOrder(token, version._id, 'not-array')).status).toBe(400);
        expect((await putOrder(token, version._id, ['alpha', 'beta', 'ghost'])).status).toBe(409);
        expect((await putOrder(token, version._id, ['alpha', 'beta'])).status).toBe(409);
        expect((await putOrder(token, version._id, ['alpha', 'beta', 'gamma', 'extra'])).status).toBe(409);
        const persisted = await WorkflowVersion.findById(version._id);
        expect(persisted?.steps.map((s) => s.key)).toEqual(['alpha', 'beta', 'gamma']); // unchanged
        const codes = await Promise.all([
          putOrder(token, version._id, ['alpha', 'beta', 'ghost']),
          putOrder(token, version._id, ['alpha', 'beta']),
        ]);
        expect(codes.every((r) => r.body.error.code === 'STEP_SET_MISMATCH')).toBe(true);
      });
    });

    describe('security & lifecycle', () => {
      it('401 unauth; 403 OPERATOR; 404 cross-tenant/nonexistent; 403 suspended; 409 non-DRAFT', async () => {
        const { token, version } = await makeThreeSteps();
        const op = await makeTenant('OPERATOR');
        const other = await makeTenant();
        const keys = ['alpha', 'beta', 'gamma'];

        expect((await request(app).put(orderPath(version._id)).send({ orderedKeys: keys })).status).toBe(401);
        expect((await putOrder(op.token, op.version._id, [])).status).toBe(403);
        expect((await putOrder(other.token, version._id, keys)).status).toBe(404);
        expect((await putOrder(token, new Types.ObjectId(), keys)).status).toBe(404);
        expect((await putOrder(token, version._id, ['gamma', 'alpha', 'beta'])).status).toBe(200);

        const sus = await makeThreeSteps();
        await Organization.updateOne({ _id: sus.org._id }, { $set: { status: 'suspended' } });
        expect((await putOrder(sus.token, sus.version._id, ['gamma', 'alpha', 'beta'])).status).toBe(403);

        for (const status of ['PUBLISHED', 'ARCHIVED'] as const) {
          await WorkflowVersion.updateOne({ _id: version._id }, { $set: { status } });
          const res = await putOrder(token, version._id, keys);
          expect(res.status).toBe(409);
          expect(res.body.error.code).toBe('VERSION_NOT_DRAFT');
        }
      });
    });

    describe('concurrency', () => {
      it('two concurrent valid reorders serialize to one complete order', async () => {
        const { token, version } = await makeThreeSteps();
        const [r1, r2] = await Promise.all([
          putOrder(token, version._id, ['gamma', 'beta', 'alpha']),
          putOrder(token, version._id, ['beta', 'alpha', 'gamma']),
        ]);
        expect([r1.status, r2.status].sort()).toEqual([200, 200]);
        const persisted = await WorkflowVersion.findById(version._id);
        const order = persisted!.steps.map((s) => s.key);
        // final state is exactly one of the two requested permutations
        expect([
          ['gamma', 'beta', 'alpha'],
          ['beta', 'alpha', 'gamma'],
        ]).toContainEqual(order);
        expect(persisted!.steps.map((s) => s.position)).toEqual([0, 1, 2]);
      });

      it('stale reorder vs concurrent add → 409, added step preserved', async () => {
        const { token, version } = await makeThreeSteps();
        const [orderRes, addRes] = await Promise.all([
          putOrder(token, version._id, ['gamma', 'alpha', 'beta']), // stale: misses 'delta'
          addStep(token, version._id, validStep('delta')),
        ]);
        // whichever serialized first, outcome is coherent:
        // - add first → reorder sees 4 keys vs 3 requested → 409
        // - reorder first → 200, then add → 201
        const persisted = await WorkflowVersion.findById(version._id);
        expect(persisted?.steps.some((s) => s.key === 'delta')).toBe(true);
        if (orderRes.status === 409) {
          expect(orderRes.body.error.code).toBe('STEP_SET_MISMATCH');
          // original order preserved (reorder rejected)
          expect(persisted!.steps.filter((s) => s.key !== 'delta').map((s) => s.key))
            .toEqual(['alpha', 'beta', 'gamma']);
        } else {
          expect(orderRes.status).toBe(200);
          expect(addRes.status).toBe(201);
        }
      });

      it('stale reorder vs concurrent delete → 409, deletion stands', async () => {
        const { token, version } = await makeThreeSteps();
        const [orderRes] = await Promise.all([
          putOrder(token, version._id, ['gamma', 'alpha', 'beta']), // stale: includes deleted 'beta'
          deleteStep(token, version._id, 'beta'),
        ]);
        const persisted = await WorkflowVersion.findById(version._id);
        expect(persisted?.steps.some((s) => s.key === 'beta')).toBe(false);
        if (orderRes.status === 409) {
          expect(orderRes.body.error.code).toBe('STEP_SET_MISMATCH');
        } else {
          // reorder committed before delete — final set must still be coherent
          expect(orderRes.status).toBe(200);
          expect(persisted!.steps.map((s) => s.position)).toEqual([0, 1]);
        }
      });

      it('reorder vs field update: updated fields survive reorder', async () => {
        const { token, version } = await makeThreeSteps();
        const [orderRes, patchRes] = await Promise.all([
          putOrder(token, version._id, ['gamma', 'alpha', 'beta']),
          patchStep(token, version._id, 'alpha', { name: 'Alpha Updated' }),
        ]);
        expect([orderRes.status, patchRes.status].sort()).toEqual([200, 200]);
        const persisted = await WorkflowVersion.findById(version._id);
        const alpha = persisted!.steps.find((s) => s.key === 'alpha');
        expect(alpha?.name).toBe('Alpha Updated');
        expect(persisted!.steps.map((s) => s.key)).toEqual(['gamma', 'alpha', 'beta']);
      });

      it('reorder racing lifecycle flip: coherent outcome', async () => {
        const { token, version } = await makeThreeSteps();
        const keys = ['gamma', 'alpha', 'beta'];
        const [orderRes] = await Promise.all([
          putOrder(token, version._id, keys),
          WorkflowVersion.updateOne({ _id: version._id }, { $set: { status: 'PUBLISHED' } }),
        ]);
        expect([200, 409]).toContain(orderRes.status);
        const persisted = await WorkflowVersion.findById(version._id);
        expect(persisted?.status).toBe('PUBLISHED');
        expect(persisted?.steps).toHaveLength(3);
        if (orderRes.status === 200) {
          expect(persisted!.steps.map((s) => s.position)).toEqual([0, 1, 2]);
        }
      });
    });
  });
});
