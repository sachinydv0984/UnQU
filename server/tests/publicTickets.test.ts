import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { Server as SocketIOServer } from 'socket.io';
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
import { Ticket } from '../src/models/ticket.model.js';
import { ProcessLog } from '../src/models/processLog.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let httpServer: HttpServer;
let sio: SocketIOServer;
let baseUrl: string;
let seq = 0;
const sockets: Socket[] = [];
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function makeFixture(opts: { orgStatus?: 'active' | 'suspended'; eventStatus?: string } = {}) {
  seq += 1;
  const user = await User.create({
    name: `User ${seq}`, email: `pt${seq}@example.com`, passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `Org ${seq}`, slug: `pt-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
    status: opts.orgStatus ?? 'active',
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  const event = await Event.create({
    organizationId: org._id, name: `E${seq}`, tokenPrefix: 'TKT',
    status: opts.eventStatus ?? 'active',
  });
  const counter = await Counter.create({
    organizationId: org._id, eventId: event._id, name: 'C', code: `C${seq}`,
    status: 'active', stepKeys: ['a'],
  });
  const workflow = await Workflow.create({
    organizationId: org._id, eventId: event._id, name: `W${seq}`, status: 'active',
  });
  const version = await WorkflowVersion.create({
    organizationId: org._id, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
    steps: [{ key: 'a', name: 'A', position: 0, estimatedDurationSec: 60, enabled: true, counterIds: [counter._id] }],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  return { user, org, token, event, counter, version };
}

const issuePublic = (eventId: string | Types.ObjectId, body: object = {}) =>
  request(app).post(`/api/v1/public/events/${eventId}/tickets`).send(body);
const lookup = (q: string) => request(app).get(`/api/v1/public/tickets/lookup?${q}`);

function connectLookup(lookupToken: string): Promise<Socket> {
  return connectAuth({ lookupToken });
}
function connectTicketId(ticketId: string): Promise<Socket> {
  return connectAuth({ ticketId });
}
function connectAuth(authPayload: Record<string, string>): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = ioc(baseUrl, { auth: authPayload, transports: ['websocket'], reconnection: false });
    s.on('connect', () => { sockets.push(s); resolve(s); });
    s.on('connect_error', (e) => reject(e));
  });
}
const suspendOrg = (orgId: Types.ObjectId | string) =>
  Organization.updateOne({ _id: orgId }, { $set: { status: 'suspended' } });
const subscribe = (s: Socket, scope: string, id: string) =>
  new Promise<{ ok: boolean; room?: string }>((resolve) => {
    s.emit('subscribe', { scope, id }, (res: { ok: boolean; room?: string }) => resolve(res));
  });

describe('public ticket issuance + lookupToken (UNQU-705)', () => {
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

  it('public issuance: 201 + lookupToken + trackingUrl; CUSTOMER ProcessLog; pinned version', async () => {
    const fx = await makeFixture();
    const res = await issuePublic(fx.event._id, { customerRef: 'cust-1' });
    expect(res.status).toBe(201);
    const d = res.body.data;
    expect(d.ticket.token).toMatch(/^TKT-1$/);
    expect(d.ticket.status).toBe('WAITING');
    expect(d.ticket.currentStepKey).toBe('a');
    expect(d.lookupToken).toBeTruthy();
    expect(d.lookupToken.length).toBeGreaterThanOrEqual(32);
    expect(d.trackingUrl).toContain(`/track?token=${d.lookupToken}`);
    // no internal ids leaked
    expect(d.ticket).not.toHaveProperty('id');
    expect(d.ticket).not.toHaveProperty('organizationId');
    expect(d.ticket).not.toHaveProperty('workflowVersionId');

    const tk = await Ticket.findOne({ eventId: fx.event._id }).lean();
    expect(tk!.lookupToken).toBe(d.lookupToken);
    expect(tk!.workflowVersionId.toString()).toBe(String(fx.version._id));
    const log = await ProcessLog.findOne({ ticketId: tk!._id, action: 'ticket.issue' }).lean();
    expect(log!.actorType).toBe('CUSTOMER');
    expect(log!.actorId).toBeUndefined();
  });

  it('guards: inactive event → 409; suspended org → 404; bad event → 404; bad body → 400', async () => {
    const fx = await makeFixture({ eventStatus: 'archived' });
    expect((await issuePublic(fx.event._id)).status).toBe(409);
    const sus = await makeFixture({ orgStatus: 'suspended' });
    expect((await issuePublic(sus.event._id)).status).toBe(404);
    expect((await issuePublic(new Types.ObjectId())).status).toBe(404);
    const ok = await makeFixture();
    expect((await issuePublic(ok.event._id, { hacker: true })).status).toBe(400);
    expect((await issuePublic('bad-id')).status).toBe(400);
  });

  it('idempotency: same key+payload → same ticket & lookupToken; changed payload → 409', async () => {
    const fx = await makeFixture();
    const r1 = await issuePublic(fx.event._id, { idempotencyKey: 'pub-1', customerRef: 'a' });
    const r2 = await issuePublic(fx.event._id, { idempotencyKey: 'pub-1', customerRef: 'a' });
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r2.body.data.ticket.token).toBe(r1.body.data.ticket.token);
    expect(r2.body.data.lookupToken).toBe(r1.body.data.lookupToken);
    expect(await Ticket.countDocuments({ eventId: fx.event._id })).toBe(1);
    const r3 = await issuePublic(fx.event._id, { idempotencyKey: 'pub-1', customerRef: 'different' });
    expect(r3.status).toBe(409);
    expect(r3.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('lookup: valid token → customer DTO; invalid/display-token/wrong-event → uniform 404', async () => {
    const fx = await makeFixture();
    const issued = await issuePublic(fx.event._id);
    const { lookupToken } = issued.body.data;
    const displayToken = issued.body.data.ticket.token;

    const ok = await lookup(`token=${lookupToken}`);
    expect(ok.status).toBe(200);
    const t = ok.body.data.ticket;
    expect(t.token).toBe(displayToken);
    expect(t.status).toBe('WAITING');
    expect(t.event.name).toBe(fx.event.name);
    expect(typeof t.stateChangedAt).toBe('string'); // UNQU-607 ordering field
    expect(t).not.toHaveProperty('id');
    expect(t).not.toHaveProperty('organizationId');

    expect((await lookup(`token=${displayToken}`)).status).toBe(400); // display token too short → rejected before lookup; NOT a credential
    expect((await lookup(`token=${lookupToken}&event=${new Types.ObjectId()}`)).status).toBe(404);
    expect((await lookup(`token=${lookupToken}&event=${fx.event._id}`)).status).toBe(200);
    expect((await lookup('token=short')).status).toBe(400);
    expect((await lookup(`token=${'x'.repeat(40)}`)).status).toBe(404);
  });

  it('socket: auth.lookupToken binds ticket room; ticket:updated flows; invalid rejected', async () => {
    const fx = await makeFixture();
    const issued = await issuePublic(fx.event._id);
    const { lookupToken } = issued.body.data;

    await expect(connectLookup('x'.repeat(40))).rejects.toThrow();
    const cust = await connectLookup(lookupToken);
    // customer subscribe needs the ticket id — resolved server-side? subscribe requires id;
    // customer flow uses ticketId-bound subscribe; lookupToken binds same room. Get id via staff view.
    const staffView = await request(app).get(`/api/v1/events/${fx.event._id}/queue`).set(auth(fx.token));
    void staffView;
    const tkDoc = await Ticket.findOne({ eventId: fx.event._id }).lean();
    const sub = await subscribe(cust, 'ticket', String(tkDoc!._id));
    expect(sub.ok).toBe(true);
    expect(sub.room).toBe(`ticket:${tkDoc!._id}`);

    const p = new Promise<Record<string, unknown>>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout ticket:updated')), 4000);
      cust.once('ticket:updated', (pl) => { clearTimeout(t); resolve(pl as Record<string, unknown>); });
    });
    await request(app).post(`/api/v1/counters/${fx.counter._id}/call-next`).set(auth(fx.token)).send({});
    const e = await p;
    expect(e.status).toBe('CALLED');
    // other scopes still denied for customer socket
    expect((await subscribe(cust, 'event', String(fx.event._id))).ok).toBe(false);
  }, 30000);

  it('staff issuance also returns lookupToken (same credential for customer handoff)', async () => {
    const fx = await makeFixture();
    const res = await request(app).post(`/api/v1/events/${fx.event._id}/tickets`).set(auth(fx.token)).send({});
    expect(res.status).toBe(201);
    expect(res.body.data.lookupToken).toBeTruthy();
    // and it works for lookup
    const lk = await lookup(`token=${res.body.data.lookupToken}`);
    expect(lk.status).toBe(200);
    expect(lk.body.data.ticket.token).toBe(res.body.data.ticket.token);
  });

  it('UNQU-702 queue position: FIFO rank within step; null when not WAITING; shifts on call', async () => {
    const fx = await makeFixture();
    const tokens: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await issuePublic(fx.event._id);
      tokens.push(r.body.data.lookupToken as string);
    }
    const pos = async (i: number) => {
      const r = await lookup(`token=${tokens[i]}`);
      return r.body.data.ticket.queue as {
        position: number | null;
        waitingInStep: number;
        estimatedWaitSeconds: number | null;
      };
    };
    // UNQU-704 ETA: durationSec=60, capacity=1 → ceil(ahead/1)*60
    expect(await pos(0)).toEqual({ position: 1, waitingInStep: 3, estimatedWaitSeconds: 0 });
    expect(await pos(1)).toEqual({ position: 2, waitingInStep: 3, estimatedWaitSeconds: 60 });
    expect(await pos(2)).toEqual({ position: 3, waitingInStep: 3, estimatedWaitSeconds: 120 });

    // call-next claims TKT-1 → TKT-2 becomes position 1
    await request(app).post(`/api/v1/counters/${fx.counter._id}/call-next`).set(auth(fx.token)).send({});
    expect(await pos(0)).toEqual({ position: null, waitingInStep: 2, estimatedWaitSeconds: null });
    expect(await pos(1)).toEqual({ position: 1, waitingInStep: 2, estimatedWaitSeconds: 0 });

    // recall → back of queue → position 2 again (behind TKT-3)
    const tk1 = await Ticket.findOne({ eventId: fx.event._id, token: 'TKT-1' }).lean();
    await request(app).post(`/api/v1/tickets/${tk1!._id}/recall`).set(auth(fx.token)).send({});
    expect(await pos(0)).toEqual({ position: 3, waitingInStep: 3, estimatedWaitSeconds: 120 }); // recall → back of queue

    // call-next claims TKT-2 (FIFO front after recall) → serve+complete → DONE → null
    await request(app).post(`/api/v1/counters/${fx.counter._id}/call-next`).set(auth(fx.token)).send({});
    const tk2 = await Ticket.findOne({ eventId: fx.event._id, token: 'TKT-2' }).lean();
    await request(app).post(`/api/v1/tickets/${tk2!._id}/serve`).set(auth(fx.token)).send({});
    await request(app).post(`/api/v1/tickets/${tk2!._id}/complete`).set(auth(fx.token)).send({});
    expect((await pos(1)).position).toBeNull();
    // TKT-1 still WAITING at back → position 2 of remaining 2
    expect(await pos(0)).toEqual({ position: 2, waitingInStep: 2, estimatedWaitSeconds: 60 });
  });

  it('UNQU-704 ETA: capacity-aware; zero eligible counters → null; pinned version respected', async () => {
    const fx = await makeFixture();
    // remove counter eligibility (stepKeys mismatch) → capacity 0 → ETA null
    await Counter.updateOne({ _id: fx.counter._id }, { $set: { stepKeys: ['other'] } });
    const r1 = await issuePublic(fx.event._id);
    const q1 = (await lookup(`token=${r1.body.data.lookupToken}`)).body.data.ticket.queue;
    expect(q1.position).toBe(1);
    expect(q1.estimatedWaitSeconds).toBeNull();

    // restore + add second eligible counter → capacity 2 → ahead2 → ceil(2/2)*60=60
    await Counter.updateOne({ _id: fx.counter._id }, { $set: { stepKeys: ['a'] } });
    await Counter.create({
      organizationId: fx.org._id, eventId: fx.event._id, name: 'C2', code: 'C2X',
      status: 'active', stepKeys: ['a'],
    });
    // counterIds on pinned step only lists counter1 → C2 NOT eligible (two-sided)
    const r2 = await issuePublic(fx.event._id);
    const r3 = await issuePublic(fx.event._id);
    const q3 = (await lookup(`token=${r3.body.data.lookupToken}`)).body.data.ticket.queue;
    expect(q3.position).toBe(3);
    expect(q3.estimatedWaitSeconds).toBe(120); // still capacity=1 (C2 not in step.counterIds)
    void r2;
  });

  it('UNQU-912 suspended org: lookup 404, both socket credentials rejected, subscribe denied', async () => {
    const fx = await makeFixture();
    const issued = await issuePublic(fx.event._id);
    const { lookupToken } = issued.body.data;
    const tkDoc = await Ticket.findOne({ eventId: fx.event._id }).lean();

    // Baseline: active org → lookup + both socket credentials work.
    expect((await lookup(`token=${lookupToken}`)).status).toBe(200);
    const cust = await connectLookup(lookupToken);
    const subBefore = await subscribe(cust, 'ticket', String(tkDoc!._id));
    expect(subBefore.ok).toBe(true);
    const legacy = await connectTicketId(String(tkDoc!._id));
    expect(legacy.connected).toBe(true);

    // Suspend the org — every customer surface must now deny.
    await suspendOrg(fx.org._id);

    const denied = await lookup(`token=${lookupToken}`);
    expect(denied.status).toBe(404);
    expect(denied.body.error.code).toBe('TICKET_NOT_FOUND'); // identical to bad credential

    await expect(connectLookup(lookupToken)).rejects.toThrow();
    await expect(connectTicketId(String(tkDoc!._id))).rejects.toThrow();

    // Socket connected BEFORE suspension: subscribe re-checks live org status.
    const subAfter = await subscribe(cust, 'ticket', String(tkDoc!._id));
    expect(subAfter.ok).toBe(false);
  }, 30000);
});
