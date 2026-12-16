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
import { Counter } from '../src/models/counter.model.js';
import { OperatorAssignment } from '../src/models/operatorAssignment.model.js';
import { ProcessLog } from '../src/models/processLog.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeUser() {
  seq += 1;
  return User.create({
    name: `User ${seq}`, email: `asg${seq}@example.com`, passwordHash: hashPassword('password-123'),
  });
}

async function makeTenant(role: 'ORG_ADMIN' | 'OPERATOR' = 'ORG_ADMIN') {
  const user = await makeUser();
  const org = await Organization.create({
    name: `Org ${seq}`, slug: `asg-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role, status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { user, org, token };
}

async function addMember(orgId: Types.ObjectId, role: 'ORG_ADMIN' | 'OPERATOR' = 'OPERATOR') {
  const user = await makeUser();
  await Membership.create({ userId: user._id, organizationId: orgId, role, status: 'active' });
  return user;
}

async function makeCounter(orgId: Types.ObjectId) {
  const event = await Event.create({
    organizationId: orgId, name: `E${++seq}`, tokenPrefix: 'TKT', status: 'active',
  });
  return Counter.create({
    organizationId: orgId, eventId: event._id, name: 'C', code: `C${seq}`,
    status: 'active', stepKeys: [],
  });
}

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const assign = (t: string, c: Types.ObjectId, userId: Types.ObjectId) =>
  request(app).post(`/api/v1/counters/${c}/assignments`).set(auth(t)).send({ userId: String(userId) });
const revoke = (t: string, c: Types.ObjectId, userId: Types.ObjectId) =>
  request(app).delete(`/api/v1/counters/${c}/assignments/${userId}`).set(auth(t));
const myCounters = (t: string, orgId: Types.ObjectId) =>
  request(app).get(`/api/v1/organizations/${orgId}/my/counters`).set(auth(t));

describe('operator↔counter assignment (UNQU-505)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('grant → my/counters shows it → revoke → gone; ProcessLog written each time', async () => {
    const admin = await makeTenant();
    const operator = await addMember(admin.org._id);
    const counter = await makeCounter(admin.org._id);

    // operator token for my/counters
    const opToken = signAccessToken({ id: String(operator._id), authVersion: operator.authVersion });
    expect((await myCounters(opToken, admin.org._id)).body.data.counters).toHaveLength(0);

    const res = await assign(admin.token, counter._id, operator._id);
    expect(res.status).toBe(201);
    expect(res.body.data.assignment.status).toBe('active');
    expect(String(res.body.data.assignment.counterId)).toBe(String(counter._id));

    const mine = await myCounters(opToken, admin.org._id);
    expect(mine.status).toBe(200);
    expect(mine.body.data.counters).toHaveLength(1);
    expect(mine.body.data.counters[0].id).toBe(String(counter._id));

    const logs = await ProcessLog.find({ action: 'counter.assign' });
    expect(logs).toHaveLength(1);
    expect(String(logs[0].counterId)).toBe(String(counter._id));

    const del = await revoke(admin.token, counter._id, operator._id);
    expect(del.status).toBe(200);
    expect(del.body.data.assignment.status).toBe('removed');
    expect((await myCounters(opToken, admin.org._id)).body.data.counters).toHaveLength(0);
    expect(await ProcessLog.countDocuments({ action: 'counter.revoke' })).toBe(1);
    // removed row retained as history
    expect(await OperatorAssignment.countDocuments({ counterId: counter._id })).toBe(1);
  });

  it('re-assign after revoke reactivates the same document', async () => {
    const admin = await makeTenant();
    const operator = await addMember(admin.org._id);
    const counter = await makeCounter(admin.org._id);
    await assign(admin.token, counter._id, operator._id);
    await revoke(admin.token, counter._id, operator._id);
    const res = await assign(admin.token, counter._id, operator._id);
    expect(res.status).toBe(201);
    expect(await OperatorAssignment.countDocuments({ counterId: counter._id })).toBe(1);
    const doc = await OperatorAssignment.findOne({ counterId: counter._id });
    expect(doc?.status).toBe('active');
  });

  it('duplicate active assignment → 409 ASSIGNMENT_EXISTS; concurrent dup → one wins', async () => {
    const admin = await makeTenant();
    const operator = await addMember(admin.org._id);
    const counter = await makeCounter(admin.org._id);
    await assign(admin.token, counter._id, operator._id);
    const dup = await assign(admin.token, counter._id, operator._id);
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('ASSIGNMENT_EXISTS');

    const op2 = await addMember(admin.org._id);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => assign(admin.token, counter._id, op2._id)),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await OperatorAssignment.countDocuments({ counterId: counter._id, status: 'active' })).toBe(2); // op1 + op2
  });

  it('rejects: cross-org user, non-member user, cross-tenant counter → uniform 404s', async () => {
    const admin = await makeTenant();
    const other = await makeTenant();
    const counter = await makeCounter(admin.org._id);

    // user from another org (has membership there, not here)
    expect((await assign(admin.token, counter._id, other.user._id)).status).toBe(404);
    // completely unknown user
    expect((await assign(admin.token, counter._id, new Types.ObjectId())).status).toBe(404);
    // suspended membership
    const suspended = await addMember(admin.org._id);
    await Membership.updateOne({ userId: suspended._id }, { $set: { status: 'suspended' } });
    expect((await assign(admin.token, counter._id, suspended._id)).status).toBe(404);
    // cross-tenant counter → 404 (counterTenant)
    const foreignCounter = await makeCounter(other.org._id);
    expect((await assign(admin.token, foreignCounter._id, admin.user._id)).status).toBe(404);
    // revoke nonexistent → 404
    expect((await revoke(admin.token, counter._id, admin.user._id)).status).toBe(404);
  });

  it('security: 401/403 chain; OPERATOR lacks assignment:manage; admin self-assign allowed', async () => {
    const admin = await makeTenant();
    const operator = await addMember(admin.org._id, 'OPERATOR');
    const opToken = signAccessToken({ id: String(operator._id), authVersion: operator.authVersion });
    const counter = await makeCounter(admin.org._id);

    expect((await request(app).post(`/api/v1/counters/${counter._id}/assignments`).send({ userId: String(operator._id) })).status).toBe(401);
    // operator has queue:read → my/counters OK; assignment:manage → 403
    expect((await myCounters(opToken, admin.org._id)).status).toBe(200);
    expect((await assign(opToken, counter._id, operator._id)).status).toBe(403);
    expect((await revoke(opToken, counter._id, operator._id)).status).toBe(403);
    // cross-tenant admin → 404
    const other = await makeTenant();
    expect((await assign(other.token, counter._id, other.user._id)).status).toBe(404);
    expect((await myCounters(other.token, admin.org._id)).status).toBe(404);
    // malformed ids → 400
    expect((await request(app).post(`/api/v1/counters/${counter._id}/assignments`).set(auth(admin.token)).send({ userId: 'bad' })).status).toBe(400);
    // admin can assign themselves (active membership satisfies BR-CO-01)
    expect((await assign(admin.token, counter._id, admin.user._id)).status).toBe(201);
  });

  it('membership suspension after grant → hasActiveCounterAssignment false (live check)', async () => {
    const admin = await makeTenant();
    const operator = await addMember(admin.org._id);
    const counter = await makeCounter(admin.org._id);
    await assign(admin.token, counter._id, operator._id);
    // revoke membership → assignment doc remains but live check fails
    await Membership.updateOne({ userId: operator._id }, { $set: { status: 'removed' } });
    const { hasActiveCounterAssignment } = await import('../src/services/assignment.service.js');
    const tenant = { organizationId: admin.org._id, userId: String(admin.user._id) } as never;
    expect(await hasActiveCounterAssignment(tenant, String(operator._id), String(counter._id))).toBe(false);
  });
});
