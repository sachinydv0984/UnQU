import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { Server as SocketIOServer, type Socket as ServerSocket } from 'socket.io';
import { io as ioc, type Socket } from 'socket.io-client';
import type { Express } from 'express';
import { Types } from 'mongoose';
import { createApp } from '../src/app.js';
import { signAccessToken } from '../src/lib/jwt.js';
import { hashPassword } from '../src/lib/password.js';
import { attachSocketGateway } from '../src/socket/gateway.js';
import { setRealtimeIo } from '../src/lib/realtime.js';
import { User } from '../src/models/user.model.js';
import { Organization } from '../src/models/organization.model.js';
import { Membership } from '../src/models/membership.model.js';
import { Event } from '../src/models/event.model.js';
import { Workflow } from '../src/models/workflow.model.js';
import { WorkflowVersion } from '../src/models/workflowVersion.model.js';
import { Counter } from '../src/models/counter.model.js';
import { OperatorAssignment } from '../src/models/operatorAssignment.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let httpServer: HttpServer;
let sio: SocketIOServer;
let baseUrl: string;
let seq = 0;
const sockets: Socket[] = [];

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function makeUser() {
  seq += 1;
  return User.create({
    name: `User ${seq}`, email: `rt${seq}@example.com`, passwordHash: hashPassword('password-123'),
  });
}

async function makeTenant(role: 'ORG_ADMIN' | 'OPERATOR' = 'ORG_ADMIN') {
  const user = await makeUser();
  const org = await Organization.create({
    name: `Org ${seq}`, slug: `rt-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role, status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { user, org, token };
}

async function makeFixture() {
  const t = await makeTenant();
  const event = await Event.create({
    organizationId: t.org._id, name: `E${seq}`, tokenPrefix: 'TKT', status: 'active',
  });
  const counter = await Counter.create({
    organizationId: t.org._id, eventId: event._id, name: 'C', code: `C${seq}`,
    status: 'active', stepKeys: ['a'],
  });
  const workflow = await Workflow.create({
    organizationId: t.org._id, eventId: event._id, name: `W${seq}`, status: 'active',
  });
  const version = await WorkflowVersion.create({
    organizationId: t.org._id, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
    steps: [{ key: 'a', name: 'A', position: 0, estimatedDurationSec: 60, enabled: true, counterIds: [counter._id] }],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  return { ...t, event, counter, workflow, version };
}

function connectSocket(token?: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = ioc(baseUrl, {
      auth: token ? { token } : {},
      transports: ['websocket'],
      reconnection: false,
    });
    s.on('connect', () => { sockets.push(s); resolve(s); });
    s.on('connect_error', (e) => reject(e));
  });
}

function connectCustomer(ticketId: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = ioc(baseUrl, {
      auth: { ticketId },
      transports: ['websocket'],
      reconnection: false,
    });
    s.on('connect', () => { sockets.push(s); resolve(s); });
    s.on('connect_error', (e) => reject(e));
  });
}

function subscribe(s: Socket, scope: string, id: string): Promise<{ ok: boolean; room?: string }> {
  return new Promise((resolve) => {
    s.emit('subscribe', { scope, id }, (res: { ok: boolean; room?: string }) => resolve(res));
  });
}

function nextEvent(s: Socket, event = 'queue:updated', ms = 4000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout waiting for ' + event)), ms);
    s.once(event, (p) => { clearTimeout(t); resolve(p as Record<string, unknown>); });
  });
}

const noEvent = (s: Socket, ms = 700) =>
  new Promise<boolean>((resolve) => {
    const t = setTimeout(() => resolve(true), ms);
    s.once('queue:updated', () => { clearTimeout(t); resolve(false); });
  });

describe('realtime socket gateway (UNQU-601–604)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
    httpServer = createServer(app);
    sio = new SocketIOServer(httpServer);
    attachSocketGateway(sio);
    setRealtimeIo(sio);
    await new Promise<void>((r) => httpServer.listen(0, r));
    baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  });
  beforeEach(clearTestDb);
  afterAll(async () => {
    for (const s of sockets) s.disconnect();
    if (sio) await new Promise((r) => sio.close(() => r(undefined)));
    if (httpServer?.listening) await new Promise((r) => httpServer.close(() => r(undefined)));
    await disconnectTestDb();
  });

  it('handshake auth: missing/invalid/expired token rejected; valid connects', async () => {
    await expect(connectSocket()).rejects.toThrow();
    await expect(connectSocket('not-a-jwt')).rejects.toThrow();
    const t = await makeTenant();
    const bad = signAccessToken({ id: String(t.user._id), authVersion: t.user.authVersion + 99 });
    await expect(connectSocket(bad)).rejects.toThrow(); // stale authVersion
    const s = await connectSocket(t.token);
    expect(s.connected).toBe(true);
  });

  it('room authz: member joins own event; cross-tenant/malformed/nonexistent denied', async () => {
    const a = await makeFixture();
    const b = await makeTenant();
    const sa = await connectSocket(a.token);
    const sb = await connectSocket(b.token);

    const ok = await subscribe(sa, 'event', String(a.event._id));
    expect(ok.ok).toBe(true);
    expect(ok.room).toBe(`event:${a.org._id}:${a.event._id}`);

    expect((await subscribe(sb, 'event', String(a.event._id))).ok).toBe(false);
    expect((await subscribe(sa, 'event', new Types.ObjectId().toHexString())).ok).toBe(false);
    expect((await subscribe(sa, 'bogus' as string, String(a.event._id))).ok).toBe(false);
    expect((await subscribe(sa, 'event', 'bad-id')).ok).toBe(false);
    // org room works for member, denied for stranger
    expect((await subscribe(sa, 'org', String(a.org._id))).ok).toBe(true);
    expect((await subscribe(sb, 'org', String(a.org._id))).ok).toBe(false);
  });

  it('counter room: OPERATOR needs active assignment; ORG_ADMIN bypasses', async () => {
    const a = await makeFixture();
    const opUser = await makeUser();
    await Membership.create({ userId: opUser._id, organizationId: a.org._id, role: 'OPERATOR', status: 'active' });
    const opToken = signAccessToken({ id: String(opUser._id), authVersion: opUser.authVersion });
    const sop = await connectSocket(opToken);

    expect((await subscribe(sop, 'counter', String(a.counter._id))).ok).toBe(false);
    await OperatorAssignment.create({
      organizationId: a.org._id, counterId: a.counter._id, userId: opUser._id,
      assignedBy: a.user._id, assignedAt: new Date(), status: 'active',
    });
    expect((await subscribe(sop, 'counter', String(a.counter._id))).ok).toBe(true);
    // admin needs no assignment
    const sa = await connectSocket(a.token);
    expect((await subscribe(sa, 'counter', String(a.counter._id))).ok).toBe(true);
    // revoked → denied on next subscribe (re-subscribe is the revalidation point)
    await OperatorAssignment.updateOne({ userId: opUser._id }, { $set: { status: 'removed' } });
    expect((await subscribe(sop, 'counter', String(a.counter._id))).ok).toBe(false);
  });

  it('emits queue:updated post-commit to event + counter rooms; payload minimal', async () => {
    const a = await makeFixture();
    const sa = await connectSocket(a.token);
    await subscribe(sa, 'event', String(a.event._id));
    await subscribe(sa, 'counter', String(a.counter._id));

    const issuedP = nextEvent(sa);
    const issue = await request(app).post(`/api/v1/events/${a.event._id}/tickets`).set(auth(a.token)).send({});
    const issued = await issuedP;
    expect(issued.action).toBe('issued');
    expect((issued.ticket as { token: string }).token).toMatch(/^TKT-/);

    const calledP = nextEvent(sa);
    await request(app).post(`/api/v1/counters/${a.counter._id}/call-next`).set(auth(a.token)).send({});
    const called = await calledP;
    expect(called.action).toBe('called');

    const tk = new Types.ObjectId((issue.body.data.ticket as { id: string }).id);
    const servedP = nextEvent(sa);
    await request(app).post(`/api/v1/tickets/${tk}/serve`).set(auth(a.token)).send({});
    expect((await servedP).action).toBe('served');
  });

  it('tenant isolation: org B socket receives nothing from org A ops', async () => {
    const a = await makeFixture();
    const b = await makeFixture();
    const sa = await connectSocket(a.token);
    const sb = await connectSocket(b.token);
    await subscribe(sa, 'event', String(a.event._id));
    await subscribe(sb, 'event', String(b.event._id));

    const bGot = nextEvent(sb).catch(() => null); // expected: B gets nothing
    await request(app).post(`/api/v1/events/${a.event._id}/tickets`).set(auth(a.token)).send({});
    // B should get nothing for A's issue — but B's own fixture is idle; assert
    // via a short negative window on B's socket for A's event room only.
    // (B is subscribed to B's event; A's emission targets A's room only.)
    const silent = await noEvent(sb, 800);
    expect(silent).toBe(true);
    void bGot;
  });

  it('no event on failed op; idempotent replay does not re-emit', async () => {
    const a = await makeFixture();
    const sa = await connectSocket(a.token);
    await subscribe(sa, 'event', String(a.event._id));

    // failed call-next (empty queue) → no event
    const silent = noEvent(sa, 800);
    const empty = await request(app).post(`/api/v1/counters/${a.counter._id}/call-next`).set(auth(a.token)).send({});
    expect(empty.status).toBe(409);
    expect(await silent).toBe(true);

    // issue + call-next with idempotency key; replay → single 'called' event
    await request(app).post(`/api/v1/events/${a.event._id}/tickets`).set(auth(a.token)).send({});
    const first = nextEvent(sa);
    await request(app).post(`/api/v1/counters/${a.counter._id}/call-next`)
      .set(auth(a.token)).set('Idempotency-Key', 'k-rt-1').send({});
    expect((await first).action).toBe('called');

    const replayP = noEvent(sa, 800);
    const replay = await request(app).post(`/api/v1/counters/${a.counter._id}/call-next`)
      .set(auth(a.token)).set('Idempotency-Key', 'k-rt-1').send({});
    expect(replay.status).toBe(200);
    expect(await replayP).toBe(true); // no second emission

    // BUG-004 regression: idempotent ticket issuance replay must not re-emit
    const firstIssue = nextEvent(sa);
    const ir1 = await request(app).post(`/api/v1/events/${a.event._id}/tickets`)
      .set(auth(a.token)).send({ idempotencyKey: 'iss-rt-1' });
    expect(ir1.status).toBe(201);
    expect((await firstIssue).action).toBe('issued');

    const issueReplaySilent = noEvent(sa, 800);
    const ir2 = await request(app).post(`/api/v1/events/${a.event._id}/tickets`)
      .set(auth(a.token)).send({ idempotencyKey: 'iss-rt-1' });
    expect(ir2.status).toBe(201);
    expect(await issueReplaySilent).toBe(true);

    // Public issuance idempotent replay must also not re-emit
    const pubFirst = nextEvent(sa);
    const pr1 = await request(app).post(`/api/v1/public/events/${a.event._id}/tickets`)
      .send({ idempotencyKey: 'pub-rt-1' });
    expect(pr1.status).toBe(201);
    expect((await pubFirst).action).toBe('issued');

    const pubReplaySilent = noEvent(sa, 800);
    const pr2 = await request(app).post(`/api/v1/public/events/${a.event._id}/tickets`)
      .send({ idempotencyKey: 'pub-rt-1' });
    expect(pr2.status).toBe(201);
    expect(await pubReplaySilent).toBe(true);
  });

  it('counter:updated — busy on call, idle on recall/complete, status on PATCH; no emit on serve; replay-safe', async () => {
    const a = await makeFixture();
    const sa = await connectSocket(a.token);
    const sub = await subscribe(sa, 'counter', String(a.counter._id));
    expect(sub.ok).toBe(true);

    const nextCounter = () =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout counter:updated')), 4000);
        sa.once('counter:updated', (p) => { clearTimeout(t); resolve(p as Record<string, unknown>); });
      });
    const noCounter = (ms = 700) =>
      new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(true), ms);
        sa.once('counter:updated', () => { clearTimeout(t); resolve(false); });
      });

    const issued = await request(app).post(`/api/v1/events/${a.event._id}/tickets`).set(auth(a.token)).send({});
    const tk = new Types.ObjectId((issued.body.data.ticket as { id: string }).id);

    // call → busy
    const p1 = nextCounter();
    const cn = await request(app).post(`/api/v1/counters/${a.counter._id}/call-next`).set(auth(a.token)).send({});
    expect(cn.status).toBe(200);
    const e1 = await p1;
    expect(e1.reason).toBe('called');
    const c1 = e1.counter as { availability: string; status: string; code: string };
    expect(c1.availability).toBe('busy');
    expect(c1.status).toBe('active');
    expect(String(e1.counterId)).toBe(String(a.counter._id));

    // recall (CALLED→WAITING) → idle
    const p2 = nextCounter();
    const rc = await request(app).post(`/api/v1/tickets/${tk}/recall`).set(auth(a.token)).send({});
    expect(rc.status).toBe(200);
    const e2 = await p2;
    expect(e2.reason).toBe('recalled');
    expect((e2.counter as { availability: string }).availability).toBe('idle');

    // call again → busy; serve → NO counter:updated (state unchanged)
    const p3 = nextCounter();
    await request(app).post(`/api/v1/counters/${a.counter._id}/call-next`).set(auth(a.token)).send({});
    await p3;
    const silentServe = noCounter();
    const sv = await request(app).post(`/api/v1/tickets/${tk}/serve`).set(auth(a.token)).send({});
    expect(sv.status).toBe(200);
    expect(await silentServe).toBe(true);

    // complete → DONE (single-step workflow) → idle
    const p4 = nextCounter();
    const cp = await request(app).post(`/api/v1/tickets/${tk}/complete`).set(auth(a.token)).send({});
    expect(cp.status).toBe(200);
    const e4 = await p4;
    expect(e4.reason).toBe('completed');
    expect((e4.counter as { availability: string }).availability).toBe('idle');

    // PATCH status → counter:updated reason=status (still idle)
    const p5 = nextCounter();
    const pt = await request(app).patch(`/api/v1/counters/${a.counter._id}`).set(auth(a.token)).send({ status: 'disabled' });
    expect(pt.status).toBe(200);
    const e5 = await p5;
    expect(e5.reason).toBe('status');
    expect((e5.counter as { status: string }).status).toBe('disabled');

    // name-only PATCH → no counter:updated
    const silentName = noCounter();
    await request(app).patch(`/api/v1/counters/${a.counter._id}`).set(auth(a.token)).send({ name: 'Renamed' });
    expect(await silentName).toBe(true);

    // idempotent call-next: re-enable, issue+call with key, replay → no dup
    await request(app).patch(`/api/v1/counters/${a.counter._id}`).set(auth(a.token)).send({ status: 'active' });
    await request(app).post(`/api/v1/events/${a.event._id}/tickets`).set(auth(a.token)).send({});
    const p6 = nextCounter();
    const r1 = await request(app).post(`/api/v1/counters/${a.counter._id}/call-next`)
      .set(auth(a.token)).set('Idempotency-Key', 'c-rt-2').send({});
    expect(r1.status).toBe(200);
    await p6;
    const silentReplay = noCounter();
    const r2 = await request(app).post(`/api/v1/counters/${a.counter._id}/call-next`)
      .set(auth(a.token)).set('Idempotency-Key', 'c-rt-2').send({});
    expect(r2.status).toBe(200);
    expect(await silentReplay).toBe(true);
  }, 30000);

  it('customer sockets: ticketId capability → own ticket room only; ticket:updated lifecycle', async () => {
    const a = await makeFixture();
    // issue two tickets; customer follows ticket 1 only
    const i1 = await request(app).post(`/api/v1/events/${a.event._id}/tickets`).set(auth(a.token)).send({});
    const i2 = await request(app).post(`/api/v1/events/${a.event._id}/tickets`).set(auth(a.token)).send({});
    const tk1 = (i1.body.data.ticket as { id: string }).id;
    const tk2 = (i2.body.data.ticket as { id: string }).id;

    // invalid ticketId → connect rejected
    await expect(connectCustomer(new Types.ObjectId().toHexString())).rejects.toThrow();
    await expect(connectCustomer('not-an-id')).rejects.toThrow();

    const cust = await connectCustomer(tk1);
    const sub = await subscribe(cust, 'ticket', tk1);
    expect(sub.ok).toBe(true);
    expect(sub.room).toBe(`ticket:${tk1}`);

    // cannot reach anything else
    expect((await subscribe(cust, 'ticket', tk2)).ok).toBe(false);
    expect((await subscribe(cust, 'org', String(a.org._id))).ok).toBe(false);
    expect((await subscribe(cust, 'event', String(a.event._id))).ok).toBe(false);
    expect((await subscribe(cust, 'counter', String(a.counter._id))).ok).toBe(false);

    const ticketEvent = () =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout ticket:updated')), 4000);
        cust.once('ticket:updated', (p) => { clearTimeout(t); resolve(p as Record<string, unknown>); });
      });

    // call-next → CALLED
    const p1 = ticketEvent();
    await request(app).post(`/api/v1/counters/${a.counter._id}/call-next`).set(auth(a.token)).send({});
    const e1 = await p1;
    expect(e1.status).toBe('CALLED');
    expect(e1.ticketId).toBe(tk1);
    expect(e1.token).toMatch(/^TKT-/);
    // customer-safe: no org/operator internals
    expect(e1).not.toHaveProperty('organizationId');
    expect(e1).not.toHaveProperty('counterId');
    // UNQU-607 ordering contract: stateChangedAt must be populated — a null
    // value makes clients discard the event as stale (regression: call-next
    // previously emitted ticket:updated without updatedAt).
    expect(typeof e1.stateChangedAt).toBe('string');

    // serve → SERVING
    const p2 = ticketEvent();
    await request(app).post(`/api/v1/tickets/${tk1}/serve`).set(auth(a.token)).send({});
    expect((await p2).status).toBe('SERVING');

    // complete → DONE (single-step workflow)
    const p3 = ticketEvent();
    await request(app).post(`/api/v1/tickets/${tk1}/complete`).set(auth(a.token)).send({});
    const e3 = await p3;
    expect(e3.status).toBe('DONE');
    expect(e3.currentStepKey).toBe('a');

    // second customer's ticket ops must NOT reach cust1's room
    const quiet = new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(true), 700);
      cust.once('ticket:updated', () => { clearTimeout(t); resolve(false); });
    });
    await request(app).post(`/api/v1/counters/${a.counter._id}/call-next`).set(auth(a.token)).send({});
    expect(await quiet).toBe(true); // tk2 got CALLED but cust only watches tk1

    // idempotent replay → no duplicate ticket:updated (same `replayed` gate
    // as queue:updated — covered by the replay test above; ticket ops share it)
  }, 30000);

  it('UNQU-607 resync: ticket:sync on subscribe; reconnect recovers latest committed state', async () => {
    const a = await makeFixture();
    // staff issue → returns lookupToken
    const issued = await request(app).post(`/api/v1/events/${a.event._id}/tickets`).set(auth(a.token)).send({});
    const tk = (issued.body.data.ticket as { id: string }).id;
    const lookupToken = issued.body.data.lookupToken as string;
    expect(lookupToken).toBeTruthy();

    const connectCust = () =>
      new Promise<Socket>((resolve, reject) => {
        const s = ioc(baseUrl, { auth: { lookupToken }, transports: ['websocket'], reconnection: false });
        s.on('connect', () => { sockets.push(s); resolve(s); });
        s.on('connect_error', (e) => reject(e));
      });
    const subscribeT = (s: Socket) =>
      new Promise<{ ok: boolean }>((resolve) => {
        s.emit('subscribe', { scope: 'ticket', id: tk }, (r: { ok: boolean }) => resolve(r));
      });

    // first connection: sync shows WAITING with ordering field
    const c1 = await connectCust();
    const syncP = new Promise<Record<string, unknown>>((resolve) => {
      c1.once('ticket:sync', (p) => resolve(p as Record<string, unknown>));
    });
    expect((await subscribeT(c1)).ok).toBe(true);
    const sync1 = await syncP;
    expect(sync1.status).toBe('WAITING');
    expect(sync1.ticketId).toBe(tk);
    expect(typeof sync1.stateChangedAt).toBe('string');
    c1.disconnect();

    // ticket transitions while customer is "offline"
    await request(app).post(`/api/v1/counters/${a.counter._id}/call-next`).set(auth(a.token)).send({});
    await request(app).post(`/api/v1/tickets/${tk}/serve`).set(auth(a.token)).send({});

    // reconnect → re-auth → resubscribe → sync shows SERVING (latest committed)
    const c2 = await connectCust();
    const syncP2 = new Promise<Record<string, unknown>>((resolve) => {
      c2.once('ticket:sync', (p) => resolve(p as Record<string, unknown>));
    });
    expect((await subscribeT(c2)).ok).toBe(true);
    const sync2 = await syncP2;
    expect(sync2.status).toBe('SERVING');
    // ordering: sync reflects post-transition commit
    expect(String(sync2.stateChangedAt) >= String(sync1.stateChangedAt)).toBe(true);

    // live updates resume after resync
    const updP = new Promise<Record<string, unknown>>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout ticket:updated')), 4000);
      c2.once('ticket:updated', (p) => { clearTimeout(t); resolve(p as Record<string, unknown>); });
    });
    await request(app).post(`/api/v1/tickets/${tk}/complete`).set(auth(a.token)).send({});
    const upd = await updP;
    expect(upd.status).toBe('DONE');
    expect(typeof upd.stateChangedAt).toBe('string');
    c2.disconnect();
  }, 30000);

  it('UNQU-607: staff ticket-room subscribe also gets ticket:sync; other scopes do not', async () => {
    const a = await makeFixture();
    const issued = await request(app).post(`/api/v1/events/${a.event._id}/tickets`).set(auth(a.token)).send({});
    const tk = (issued.body.data.ticket as { id: string }).id;
    const sa = await connectSocket(a.token);
    const syncP = new Promise<Record<string, unknown>>((resolve) => {
      sa.once('ticket:sync', (p) => resolve(p as Record<string, unknown>));
    });
    expect((await subscribe(sa, 'ticket', tk)).ok).toBe(true);
    const sync = await syncP;
    expect(sync.status).toBe('WAITING');
    // event-room subscribe → no ticket:sync
    const sa2events = new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(true), 500);
      sa.once('ticket:sync', () => { clearTimeout(t); resolve(false); });
    });
    await subscribe(sa, 'event', String(a.event._id));
    expect(await sa2events).toBe(true);
  }, 20000);

  it('UNQU-908: suspended org members cannot subscribe to any room scope', async () => {
    const a = await makeFixture();
    const issued = await request(app).post(`/api/v1/events/${a.event._id}/tickets`).set(auth(a.token)).send({});
    const tk = (issued.body.data.ticket as { id: string }).id;

    // Sanity: active org subscribes fine.
    const before = await connectSocket(a.token);
    expect((await subscribe(before, 'event', String(a.event._id))).ok).toBe(true);
    before.disconnect();

    await Organization.updateOne({ _id: a.org._id }, { $set: { status: 'suspended' } });
    const s = await connectSocket(a.token); // handshake still valid — membership/user unchanged
    expect((await subscribe(s, 'org', String(a.org._id))).ok).toBe(false);
    expect((await subscribe(s, 'event', String(a.event._id))).ok).toBe(false);
    expect((await subscribe(s, 'counter', String(a.counter._id))).ok).toBe(false);
    expect((await subscribe(s, 'ticket', tk)).ok).toBe(false);
    s.disconnect();

    // Reactivation restores access (status is checked live per subscribe).
    await Organization.updateOne({ _id: a.org._id }, { $set: { status: 'active' } });
    const s2 = await connectSocket(a.token);
    expect((await subscribe(s2, 'event', String(a.event._id))).ok).toBe(true);
    s2.disconnect();
  }, 20000);
});
