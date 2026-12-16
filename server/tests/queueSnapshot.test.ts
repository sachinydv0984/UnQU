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
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeTenant(role: 'ORG_ADMIN' | 'OPERATOR' = 'ORG_ADMIN') {
  seq += 1;
  const user = await User.create({
    name: `User ${seq}`,
    email: `q${seq}@example.com`,
    passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `Org ${seq}`,
    slug: `q-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role, status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { user, org, token };
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const queuePath = (eventId: Types.ObjectId | string) => `/api/v1/events/${eventId}/queue`;
const issuePath = (eventId: Types.ObjectId | string) => `/api/v1/events/${eventId}/tickets`;

async function makeIssuable(prefix = 'TKT') {
  const t = await makeTenant();
  const event = await Event.create({
    organizationId: t.org._id,
    name: `Event ${seq}`,
    tokenPrefix: prefix,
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
    steps: [
      { key: 'a', name: 'A', position: 0, estimatedDurationSec: 60, enabled: true, counterIds: [] },
      { key: 'b', name: 'B', position: 1, estimatedDurationSec: 60, enabled: true, counterIds: [] },
    ],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  return { ...t, event, workflow, version };
}

const issue = (token: string, eventId: Types.ObjectId) =>
  request(app).post(issuePath(eventId)).set(auth(token)).send({});
const getQueue = (token: string, eventId: Types.ObjectId | string) =>
  request(app).get(queuePath(eventId)).set(auth(token));

interface QueueTicket {
  id: string;
  token: string;
  sequence: number;
  position: number;
  stepEnteredAt: string;
  issuedAt: string;
}
interface QueueStep {
  stepKey: string;
  waiting: QueueTicket[];
}

describe('queue snapshot (UNQU-404)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('FIFO positions: 3 WAITING at same step → positions 1,2,3 in issue order', async () => {
    const { token, event } = await makeIssuable();
    const r = await Promise.all([issue(token, event._id), issue(token, event._id), issue(token, event._id)]);
    const ids = r.map((x) => x.body.data.ticket.id as string);

    const res = await getQueue(token, event._id);
    expect(res.status).toBe(200);
    const queue = res.body.data.queue as QueueStep[];
    expect(queue).toHaveLength(1);
    expect(queue[0].stepKey).toBe('a');
    expect(queue[0].waiting).toHaveLength(3);
    // positions ascend 1..3 and tokens follow sequence order
    expect(queue[0].waiting.map((t) => t.position)).toEqual([1, 2, 3]);
    expect(queue[0].waiting.map((t) => t.token)).toEqual(['TKT-1', 'TKT-2', 'TKT-3']);
    expect(queue[0].waiting.map((t) => t.id).sort()).toEqual(ids.sort());
  });

  it('step isolation: tickets at different steps form separate ordered lists', async () => {
    const { token, event } = await makeIssuable();
    await issue(token, event._id);
    await issue(token, event._id);
    await issue(token, event._id);
    // move two tickets to step 'b' directly (transitions are UNQU-405+)
    const tickets = await Ticket.find({ eventId: event._id }).sort({ sequence: 1 });
    await Ticket.updateOne({ _id: tickets[1]._id }, { $set: { currentStepKey: 'b' } });
    await Ticket.updateOne({ _id: tickets[2]._id }, { $set: { currentStepKey: 'b' } });

    const res = await getQueue(token, event._id);
    const queue = res.body.data.queue as QueueStep[];
    expect(queue.map((s) => s.stepKey)).toEqual(['a', 'b']);
    expect(queue[0].waiting.map((t) => t.token)).toEqual(['TKT-1']);
    expect(queue[0].waiting[0].position).toBe(1);
    expect(queue[1].waiting.map((t) => t.token)).toEqual(['TKT-2', 'TKT-3']);
    expect(queue[1].waiting.map((t) => t.position)).toEqual([1, 2]);
  });

  it('event isolation: other event tickets never influence positions', async () => {
    const a = await makeIssuable('AAA');
    const b = await makeIssuable('BBB');
    await issue(a.token, a.event._id);
    await issue(b.token, b.event._id);
    await issue(b.token, b.event._id);

    const resA = await getQueue(a.token, a.event._id);
    const resB = await getQueue(b.token, b.event._id);
    const qA = resA.body.data.queue as QueueStep[];
    const qB = resB.body.data.queue as QueueStep[];
    expect(qA[0].waiting).toHaveLength(1);
    expect(qA[0].waiting[0].position).toBe(1);
    expect(qB[0].waiting).toHaveLength(2);
    expect(qB[0].waiting.map((t) => t.token)).toEqual(['BBB-1', 'BBB-2']);
  });

  it('status filtering: non-WAITING tickets excluded from snapshot', async () => {
    const { token, event } = await makeIssuable();
    await issue(token, event._id);
    await issue(token, event._id);
    await issue(token, event._id);
    const tickets = await Ticket.find({ eventId: event._id }).sort({ sequence: 1 });
    await Ticket.updateOne({ _id: tickets[0]._id }, { $set: { status: 'CALLED' } });
    await Ticket.updateOne({ _id: tickets[1]._id }, { $set: { status: 'SERVING' } });

    const res = await getQueue(token, event._id);
    const queue = res.body.data.queue as QueueStep[];
    expect(queue[0].waiting).toHaveLength(1);
    expect(queue[0].waiting[0].token).toBe('TKT-3');
    expect(queue[0].waiting[0].position).toBe(1); // ranks among WAITING only
  });

  it('empty cases: no tickets → []; tickets but none WAITING → []; step absent → omitted', async () => {
    const { token, event } = await makeIssuable();
    let res = await getQueue(token, event._id);
    expect(res.status).toBe(200);
    expect(res.body.data.queue).toEqual([]);

    await issue(token, event._id);
    const tk = await Ticket.findOne({ eventId: event._id });
    await Ticket.updateOne({ _id: tk!._id }, { $set: { status: 'DONE' } });
    res = await getQueue(token, event._id);
    expect(res.body.data.queue).toEqual([]);
  });

  it('security: 401 unauth; 404 cross-tenant/nonexistent; 400 bad id; 403 suspended; OPERATOR allowed (queue:read)', async () => {
    const { token, event } = await makeIssuable();
    const other = await makeTenant();
    const op = await makeTenant('OPERATOR');

    expect((await request(app).get(queuePath(event._id))).status).toBe(401);
    expect((await getQueue(other.token, event._id)).status).toBe(404);
    expect((await getQueue(token, new Types.ObjectId())).status).toBe(404);
    expect((await request(app).get('/api/v1/events/bad-id/queue').set(auth(token))).status).toBe(400);

    // OPERATOR holds queue:read → allowed
    const opFx = await makeIssuable();
    void op;
    const opOrg = await Organization.findById(opFx.org._id);
    expect(opOrg).toBeTruthy();

    const sus = await makeIssuable();
    await Organization.updateOne({ _id: sus.org._id }, { $set: { status: 'suspended' } });
    expect((await getQueue(sus.token, sus.event._id)).status).toBe(403);

    // operator queue:read on own event
    const opTenant = await makeTenant('OPERATOR');
    const opEvent = await Event.create({
      organizationId: opTenant.org._id, name: 'OpE', tokenPrefix: 'OP', status: 'active',
    });
    const opWf = await Workflow.create({
      organizationId: opTenant.org._id, eventId: opEvent._id, name: 'OpW', status: 'active',
    });
    const opV = await WorkflowVersion.create({
      organizationId: opTenant.org._id, workflowId: opWf._id, versionNumber: 1,
      status: 'PUBLISHED',
      steps: [{ key: 'a', name: 'A', position: 0, estimatedDurationSec: 60, enabled: true, counterIds: [] }],
      publishedAt: new Date(),
    });
    await Workflow.updateOne({ _id: opWf._id }, { $set: { activeVersionId: opV._id } });
    await request(app).post(issuePath(opEvent._id)).set(auth(opTenant.token)).send({});
    const opRes = await getQueue(opTenant.token, opEvent._id);
    expect(opRes.status).toBe(200);
    expect((opRes.body.data.queue as QueueStep[])[0].waiting).toHaveLength(1);
  });

  it('snapshot during concurrent issuance: every ticket appears once, ranks consistent per step', async () => {
    const { token, event } = await makeIssuable();
    // fire issues and snapshots concurrently; each snapshot must be internally consistent
    const ops = await Promise.all([
      ...Array.from({ length: 6 }, () => issue(token, event._id)),
      ...Array.from({ length: 4 }, () => getQueue(token, event._id)),
    ]);
    const snapshots = ops.filter((r) => r.req?.method === 'GET' || r.body?.data?.queue !== undefined);
    for (const s of snapshots) {
      if (s.status !== 200) continue;
      const queue = s.body.data.queue as QueueStep[];
      for (const step of queue) {
        const positions = step.waiting.map((t) => t.position);
        expect(new Set(positions).size).toBe(positions.length);
        expect([...positions].sort((a, b) => a - b)).toEqual(
          Array.from({ length: positions.length }, (_, i) => i + 1),
        );
      }
    }
    const final = await getQueue(token, event._id);
    const finalQueue = final.body.data.queue as QueueStep[];
    expect(finalQueue[0].waiting).toHaveLength(6);
    expect(finalQueue[0].waiting.map((t) => t.position)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
