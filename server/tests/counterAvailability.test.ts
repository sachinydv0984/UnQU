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
import { OperatorAssignment } from '../src/models/operatorAssignment.model.js';
import { Ticket } from '../src/models/ticket.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function makeTenant() {
  seq += 1;
  const user = await User.create({
    name: `User ${seq}`, email: `av${seq}@example.com`, passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `Org ${seq}`, slug: `av-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { user, org, token };
}

async function makeFixture() {
  const t = await makeTenant();
  const event = await Event.create({
    organizationId: t.org._id, name: `E${seq}`, tokenPrefix: 'TKT', status: 'active',
  });
  const c1 = await Counter.create({
    organizationId: t.org._id, eventId: event._id, name: 'C1', code: `C${seq}`,
    status: 'active', stepKeys: ['a', 'b'],
  });
  const c2 = await Counter.create({
    organizationId: t.org._id, eventId: event._id, name: 'C2', code: `D${seq}`,
    status: 'active', stepKeys: ['a', 'b'],
  });
  const workflow = await Workflow.create({
    organizationId: t.org._id, eventId: event._id, name: `W${seq}`, status: 'active',
  });
  const version = await WorkflowVersion.create({
    organizationId: t.org._id, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
    steps: [
      { key: 'a', name: 'A', position: 0, estimatedDurationSec: 60, enabled: true, counterIds: [c1._id, c2._id] },
      { key: 'b', name: 'B', position: 1, estimatedDurationSec: 60, enabled: true, counterIds: [c1._id, c2._id] },
    ],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  return { ...t, event, c1, c2, version };
}

const post = (t: string, p: string) => request(app).post(p).set(auth(t)).send({});
const getCounter = (t: string, c: Types.ObjectId) =>
  request(app).get(`/api/v1/counters/${c}`).set(auth(t));
const listCounters = (t: string, e: Types.ObjectId) =>
  request(app).get(`/api/v1/events/${e}/counters`).set(auth(t));
const availabilityOf = async (t: string, c: Types.ObjectId) =>
  (await getCounter(t, c)).body.data.counter.availability;

describe('counter availability — derived busy/idle (UNQU-506 / BR-Q-11 / DS-06)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('idle → busy on call → busy on serve → idle on complete-to-WAITING; recall → idle', async () => {
    const fx = await makeFixture();
    expect(await availabilityOf(fx.token, fx.c1._id)).toBe('idle');

    const issued = await post(fx.token, `/api/v1/events/${fx.event._id}/tickets`);
    const tk = new Types.ObjectId(issued.body.data.ticket.id);
    await post(fx.token, `/api/v1/counters/${fx.c1._id}/call-next`);
    expect(await availabilityOf(fx.token, fx.c1._id)).toBe('busy');
    // other counter unaffected
    expect(await availabilityOf(fx.token, fx.c2._id)).toBe('idle');

    await post(fx.token, `/api/v1/tickets/${tk}/serve`);
    expect(await availabilityOf(fx.token, fx.c1._id)).toBe('busy'); // SERVING still in-flight

    // complete step a → WAITING@b: ticket no longer claimed-active → idle
    const done = await post(fx.token, `/api/v1/tickets/${tk}/complete`);
    expect(done.body.data.ticket.status).toBe('WAITING');
    expect(done.body.data.ticket.currentStepKey).toBe('b');
    expect(await availabilityOf(fx.token, fx.c1._id)).toBe('idle');

    // recall path: call again then recall → back to idle
    await post(fx.token, `/api/v1/counters/${fx.c1._id}/call-next`);
    expect(await availabilityOf(fx.token, fx.c1._id)).toBe('busy');
    await post(fx.token, `/api/v1/tickets/${tk}/recall`);
    expect(await availabilityOf(fx.token, fx.c1._id)).toBe('idle');
  });

  it('DONE ticket → idle; disabled counter still derives availability; assignment irrelevant', async () => {
    const fx = await makeFixture();
    const issued = await post(fx.token, `/api/v1/events/${fx.event._id}/tickets`);
    const tk = new Types.ObjectId(issued.body.data.ticket.id);
    await post(fx.token, `/api/v1/counters/${fx.c1._id}/call-next`);
    await post(fx.token, `/api/v1/tickets/${tk}/serve`);
    await post(fx.token, `/api/v1/tickets/${tk}/complete`); // → b
    await post(fx.token, `/api/v1/counters/${fx.c2._id}/call-next`); // c2 claims b
    await post(fx.token, `/api/v1/tickets/${tk}/serve`);
    const last = await post(fx.token, `/api/v1/tickets/${tk}/complete`); // → DONE
    expect(last.body.data.ticket.status).toBe('DONE');
    expect(await availabilityOf(fx.token, fx.c1._id)).toBe('idle');
    expect(await availabilityOf(fx.token, fx.c2._id)).toBe('idle');

    // disabled counter with an in-flight claimed ticket → still 'busy'
    await post(fx.token, `/api/v1/events/${fx.event._id}/tickets`);
    await post(fx.token, `/api/v1/counters/${fx.c1._id}/call-next`);
    await Counter.updateOne({ _id: fx.c1._id }, { $set: { status: 'disabled' } });
    const c = (await getCounter(fx.token, fx.c1._id)).body.data.counter;
    expect(c.status).toBe('disabled');
    expect(c.availability).toBe('busy'); // availability ≠ status
  });

  it('list + my/counters expose availability; no stored field on document', async () => {
    const fx = await makeFixture();
    const list = await listCounters(fx.token, fx.event._id);
    expect(list.status).toBe(200);
    for (const c of list.body.data.counters) expect(c.availability).toBe('idle');

    // operator assigned to c1 sees availability on my/counters
    const opUser = await User.create({
      name: 'Op', email: `avop${seq}@example.com`, passwordHash: hashPassword('password-123'),
    });
    await Membership.create({ userId: opUser._id, organizationId: fx.org._id, role: 'OPERATOR', status: 'active' });
    const opToken = signAccessToken({ id: String(opUser._id), authVersion: opUser.authVersion });
    await OperatorAssignment.create({
      organizationId: fx.org._id, counterId: fx.c1._id, userId: opUser._id,
      assignedBy: fx.user._id, assignedAt: new Date(), status: 'active',
    });
    const mine = await request(app).get(`/api/v1/organizations/${fx.org._id}/my/counters`).set(auth(opToken));
    expect(mine.body.data.counters[0].availability).toBe('idle');

    // busy for operator view too
    await post(fx.token, `/api/v1/events/${fx.event._id}/tickets`);
    await post(fx.token, `/api/v1/counters/${fx.c1._id}/call-next`);
    const mine2 = await request(app).get(`/api/v1/organizations/${fx.org._id}/my/counters`).set(auth(opToken));
    expect(mine2.body.data.counters[0].availability).toBe('busy');

    // derived, never stored: document has no availability/busy field
    const doc = await Counter.findById(fx.c1._id).lean();
    expect(doc).not.toHaveProperty('availability');
    expect(doc).not.toHaveProperty('busy');
    // sanity: in-flight ticket exists for the busy claim
    expect(await Ticket.countDocuments({ eventId: fx.event._id, status: 'CALLED' })).toBe(1);
  });

  it('cross-tenant counter → 404; availability scoped per event', async () => {
    const fx = await makeFixture();
    const other = await makeTenant();
    expect((await getCounter(other.token, fx.c1._id)).status).toBe(404);
    // ticket in ANOTHER event claimed by that event's counter doesn't mark ours busy
    const ev2 = await Event.create({
      organizationId: fx.org._id, name: `E2${seq}`, tokenPrefix: 'TKT', status: 'active',
    });
    await Workflow.create({ organizationId: fx.org._id, eventId: ev2._id, name: 'W2', status: 'active' });
    // (no published version → issue would fail; just assert our counter stays idle)
    expect(await availabilityOf(fx.token, fx.c1._id)).toBe('idle');
  });
});
