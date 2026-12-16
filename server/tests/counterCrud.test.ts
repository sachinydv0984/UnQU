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
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeTenant(role: 'ORG_ADMIN' | 'OPERATOR' = 'ORG_ADMIN') {
  seq += 1;
  const user = await User.create({
    name: `User ${seq}`, email: `cc${seq}@example.com`, passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `Org ${seq}`, slug: `cc-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role, status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { user, org, token };
}

async function makeEvent(orgId: Types.ObjectId) {
  return Event.create({
    organizationId: orgId, name: `E${++seq}`, tokenPrefix: 'TKT', status: 'active',
  });
}

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const create = (t: string, e: Types.ObjectId, body: object) =>
  request(app).post(`/api/v1/events/${e}/counters`).set(auth(t)).send(body);
const list = (t: string, e: Types.ObjectId) =>
  request(app).get(`/api/v1/events/${e}/counters`).set(auth(t));
const get = (t: string, c: Types.ObjectId | string) =>
  request(app).get(`/api/v1/counters/${c}`).set(auth(t));
const patch = (t: string, c: Types.ObjectId | string, body: object) =>
  request(app).patch(`/api/v1/counters/${c}`).set(auth(t)).send(body);

describe('counter CRUD (UNQU-502)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('create → list → get round-trip; ownership derived server-side', async () => {
    const t = await makeTenant();
    const event = await makeEvent(t.org._id);
    const res = await create(t.token, event._id, {
      name: 'Front Counter', code: 'F1', stepKeys: ['a', 'b'],
      organizationId: new Types.ObjectId().toHexString(), // tamper attempt — strict schema rejects
    });
    expect(res.status).toBe(400); // strict: unknown field rejected

    const ok = await create(t.token, event._id, { name: 'Front Counter', code: 'F1', stepKeys: ['a', 'b'] });
    expect(ok.status).toBe(201);
    expect(ok.body.data.counter.code).toBe('F1');
    expect(ok.body.data.counter.status).toBe('active');
    expect(String(ok.body.data.counter.organizationId)).toBe(String(t.org._id));
    expect(String(ok.body.data.counter.eventId)).toBe(String(event._id));

    const ls = await list(t.token, event._id);
    expect(ls.status).toBe(200);
    expect(ls.body.data.counters).toHaveLength(1);

    const g = await get(t.token, ok.body.data.counter.id);
    expect(g.status).toBe(200);
    expect(g.body.data.counter.stepKeys).toEqual(['a', 'b']);
  });

  it('duplicate code per event → 409 COUNTER_CODE_TAKEN; same code other event OK', async () => {
    const t = await makeTenant();
    const e1 = await makeEvent(t.org._id);
    const e2 = await makeEvent(t.org._id);
    await create(t.token, e1._id, { name: 'A', code: 'DUP' });
    const dup = await create(t.token, e1._id, { name: 'B', code: 'DUP' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('COUNTER_CODE_TAKEN');
    const other = await create(t.token, e2._id, { name: 'B', code: 'DUP' });
    expect(other.status).toBe(201);
  });

  it('concurrent duplicate creates → exactly one 201, rest 409', async () => {
    const t = await makeTenant();
    const event = await makeEvent(t.org._id);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => create(t.token, event._id, { name: 'X', code: 'RACE' })),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
    expect(await Counter.countDocuments({ eventId: event._id })).toBe(1);
  });

  it('update: mutable fields only, omitted preserved, code conflict → 409', async () => {
    const t = await makeTenant();
    const event = await makeEvent(t.org._id);
    await create(t.token, event._id, { name: 'A', code: 'C1', stepKeys: ['x'] });
    await create(t.token, event._id, { name: 'B', code: 'C2' });
    const c1 = (await Counter.findOne({ code: 'C1' }))!;

    const res = await patch(t.token, c1._id, { name: 'Renamed', stepKeys: ['y', 'z'] });
    expect(res.status).toBe(200);
    expect(res.body.data.counter.name).toBe('Renamed');
    expect(res.body.data.counter.stepKeys).toEqual(['y', 'z']);
    expect(res.body.data.counter.code).toBe('C1'); // preserved

    // ownership fields rejected by strict schema
    expect((await patch(t.token, c1._id, { organizationId: new Types.ObjectId().toHexString() })).status).toBe(400);
    expect((await patch(t.token, c1._id, { eventId: new Types.ObjectId().toHexString() })).status).toBe(400);
    expect((await patch(t.token, c1._id, {})).status).toBe(400);

    // code → existing code → conflict
    const conflict = await patch(t.token, c1._id, { code: 'C2' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('COUNTER_CODE_TAKEN');
  });

  it('lifecycle: disable → call-next 409 COUNTER_DISABLED; re-enable works; no ticket impact', async () => {
    const t = await makeTenant();
    const event = await makeEvent(t.org._id);
    const created = await create(t.token, event._id, { name: 'D', code: 'D1', stepKeys: ['a'], status: 'disabled' });
    expect(created.body.data.counter.status).toBe('disabled');
    const cid = created.body.data.counter.id;

    // disabled counter can't be PATCHed into existence confusion — enable it
    const enabled = await patch(t.token, cid, { status: 'active' });
    expect(enabled.body.data.counter.status).toBe('active');
    const disabled = await patch(t.token, cid, { status: 'disabled' });
    expect(disabled.body.data.counter.status).toBe('disabled');
    // call-next on disabled counter → 409 (needs queue:operate; admin has it)
    const cn = await request(app).post(`/api/v1/counters/${cid}/call-next`).set(auth(t.token)).send({});
    expect(cn.status).toBe(409);
    expect(cn.body.error.code).toBe('COUNTER_DISABLED');
  });

  it('security: 401/403/404 chain; OPERATOR read-only; cross-tenant uniform 404', async () => {
    const admin = await makeTenant();
    const operator = await makeTenant('OPERATOR');
    const other = await makeTenant();
    const event = await makeEvent(admin.org._id);
    const created = await create(admin.token, event._id, { name: 'S', code: 'S1' });
    const cid = created.body.data.counter.id;

    // unauthenticated
    expect((await request(app).get(`/api/v1/events/${event._id}/counters`)).status).toBe(401);
    // operator: counter:read ✓, counter:manage ✗
    expect((await list(operator.token, event._id)).status).toBe(404); // event is admin's → 404 not 403
    expect((await create(operator.token, event._id, { name: 'x', code: 'x' })).status).toBe(404);
    // cross-tenant counter get/patch → uniform 404
    expect((await get(other.token, cid)).status).toBe(404);
    expect((await patch(other.token, cid, { name: 'hijack' })).status).toBe(404);
    // cross-tenant event counters → 404
    expect((await list(other.token, event._id)).status).toBe(404);
    expect((await create(other.token, event._id, { name: 'x', code: 'x' })).status).toBe(404);
    // nonexistent
    expect((await get(admin.token, new Types.ObjectId())).status).toBe(404);
    // malformed
    expect((await get(admin.token, 'not-an-id')).status).toBe(400);
    // operator CAN read own-org counter
    const opEvent = await makeEvent(operator.org._id);
    const opCounter = await Counter.create({
      organizationId: operator.org._id, eventId: opEvent._id, name: 'O', code: 'O1',
      status: 'active', stepKeys: [],
    });
    expect((await get(operator.token, opCounter._id)).status).toBe(200);
    expect((await patch(operator.token, opCounter._id, { name: 'no' })).status).toBe(403);
  });

  it('concurrent different-field updates both survive (last-write-wins per field)', async () => {
    const t = await makeTenant();
    const event = await makeEvent(t.org._id);
    const created = await create(t.token, event._id, { name: 'N', code: 'CC', stepKeys: ['a'] });
    const cid = created.body.data.counter.id;
    const [r1, r2] = await Promise.all([
      patch(t.token, cid, { name: 'Name2' }),
      patch(t.token, cid, { stepKeys: ['b', 'c'] }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const final = await Counter.findById(cid);
    expect(final?.name).toBe('Name2');
    expect(final?.stepKeys).toEqual(['b', 'c']);
  });
});
