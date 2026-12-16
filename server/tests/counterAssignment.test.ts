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

async function makeTenant() {
  seq += 1;
  const user = await User.create({
    name: `User ${seq}`, email: `ca${seq}@example.com`, passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `Org ${seq}`, slug: `ca-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { user, org, token };
}

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function makeDraftWorkflow(t: { org: { _id: Types.ObjectId }; token: string }) {
  const event = await Event.create({
    organizationId: t.org._id, name: `E${seq}`, tokenPrefix: 'TKT', status: 'active',
  });
  const workflow = await Workflow.create({
    organizationId: t.org._id, eventId: event._id, name: `W${seq}`, status: 'draft',
  });
  const version = await WorkflowVersion.create({
    organizationId: t.org._id, workflowId: workflow._id, versionNumber: 1,
    status: 'DRAFT', steps: [],
  });
  return { event, workflow, version };
}

const makeCounter = (orgId: Types.ObjectId, eventId: Types.ObjectId, code: string, status = 'active') =>
  Counter.create({
    organizationId: orgId, eventId, name: code, code, status, stepKeys: [],
  });

const addStep = (t: string, v: Types.ObjectId, body: object) =>
  request(app).post(`/api/v1/workflowversions/${v}/steps`).set(auth(t)).send(body);
const patchStep = (t: string, v: Types.ObjectId, key: string, body: object) =>
  request(app).patch(`/api/v1/workflowversions/${v}/steps/${key}`).set(auth(t)).send(body);
const publish = (t: string, v: Types.ObjectId) =>
  request(app).post(`/api/v1/workflowversions/${v}/publish`).set(auth(t)).send({});
const stepBody = (key: string, extra: object = {}) => ({
  key, name: `Step ${key}`, estimatedDurationSec: 60, ...extra,
});

describe('counter-per-step assignment (UNQU-309)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('addStep with same-event counterIds → persisted, deduped', async () => {
    const t = await makeTenant();
    const { event, version } = await makeDraftWorkflow(t);
    const c1 = await makeCounter(t.org._id, event._id, 'C1');
    const c2 = await makeCounter(t.org._id, event._id, 'C2');

    const res = await addStep(t.token, version._id, stepBody('a', {
      counterIds: [String(c1._id), String(c2._id), String(c1._id)], // dupe
    }));
    expect(res.status).toBe(201);
    const step = res.body.data.version.steps.find((s: { key: string }) => s.key === 'a');
    expect(step.counterIds.map(String).sort()).toEqual([String(c1._id), String(c2._id)].sort());
  });

  it('addStep rejects cross-event, cross-org, and nonexistent counters → 400 INVALID_COUNTER_REFERENCE', async () => {
    const t = await makeTenant();
    const other = await makeTenant();
    const { event, version } = await makeDraftWorkflow(t);
    const otherEvent = await Event.create({
      organizationId: t.org._id, name: `OE${seq}`, tokenPrefix: 'TKT', status: 'active',
    });
    const crossEvent = await makeCounter(t.org._id, otherEvent._id, 'XE');
    const crossOrg = await makeCounter(other.org._id, (await Event.create({
      organizationId: other.org._id, name: `OE2${seq}`, tokenPrefix: 'TKT', status: 'active',
    }))._id, 'XO');

    for (const bad of [
      String(crossEvent._id),
      String(crossOrg._id),
      new Types.ObjectId().toHexString(),
    ]) {
      const res = await addStep(t.token, version._id, stepBody(`k${bad.slice(-4)}`, { counterIds: [bad] }));
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_COUNTER_REFERENCE');
    }
    // version unchanged — no partial write
    const v = await WorkflowVersion.findById(version._id);
    expect(v?.steps).toHaveLength(0);
    void event;
  });

  it('updateStep counterIds: valid accepted, invalid rejected; other fields preserved', async () => {
    const t = await makeTenant();
    const { event, version } = await makeDraftWorkflow(t);
    const c1 = await makeCounter(t.org._id, event._id, 'C1');
    await addStep(t.token, version._id, stepBody('a', { counterIds: [String(c1._id)] }));

    const ok = await patchStep(t.token, version._id, 'a', { counterIds: [] });
    expect(ok.status).toBe(200);
    expect(ok.body.data.version.steps[0].counterIds).toEqual([]);

    const bad = await patchStep(t.token, version._id, 'a', {
      counterIds: [new Types.ObjectId().toHexString()],
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_COUNTER_REFERENCE');

    // name-only patch unaffected by counter validation path
    const nameOnly = await patchStep(t.token, version._id, 'a', { name: 'Renamed' });
    expect(nameOnly.status).toBe(200);
    expect(nameOnly.body.data.version.steps[0].name).toBe('Renamed');
  });

  it('publish: bogus counterId (written directly, bypassing service) → 400 WORKFLOW_VALIDATION_FAILED', async () => {
    const t = await makeTenant();
    const { event, version } = await makeDraftWorkflow(t);
    const c1 = await makeCounter(t.org._id, event._id, 'C1');
    // seed draft directly with an invalid counter ref (simulates legacy/bad data)
    await WorkflowVersion.updateOne(
      { _id: version._id },
      { $set: { steps: [{
        key: 'a', name: 'A', position: 0, estimatedDurationSec: 60,
        enabled: true, counterIds: [c1._id, new Types.ObjectId()],
      }] } },
    );
    const res = await publish(t.token, version._id);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('WORKFLOW_VALIDATION_FAILED');
    expect((await WorkflowVersion.findById(version._id))?.status).toBe('DRAFT');
  });

  it('publish: valid counterIds pass; disabled counter is valid configuration', async () => {
    const t = await makeTenant();
    const { event, version } = await makeDraftWorkflow(t);
    const disabled = await makeCounter(t.org._id, event._id, 'DC', 'disabled');
    await addStep(t.token, version._id, stepBody('a', { counterIds: [String(disabled._id)] }));
    const res = await publish(t.token, version._id);
    expect(res.status).toBe(200);
    expect(res.body.data.version.status).toBe('PUBLISHED');
  });

  it('published version is immutable: step counterIds PATCH → 409 VERSION_NOT_DRAFT', async () => {
    const t = await makeTenant();
    const { event, version } = await makeDraftWorkflow(t);
    const c1 = await makeCounter(t.org._id, event._id, 'C1');
    await addStep(t.token, version._id, stepBody('a'));
    await publish(t.token, version._id);
    const res = await patchStep(t.token, version._id, 'a', { counterIds: [String(c1._id)] });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VERSION_NOT_DRAFT');
    const v = await WorkflowVersion.findById(version._id);
    expect(v?.steps[0].counterIds).toHaveLength(0);
  });

  it('counterIds empty array is valid (step serves no counter until configured)', async () => {
    const t = await makeTenant();
    const { version } = await makeDraftWorkflow(t);
    const res = await addStep(t.token, version._id, stepBody('solo'));
    expect(res.status).toBe(201);
    expect(res.body.data.version.steps[0].counterIds).toEqual([]);
  });
});
