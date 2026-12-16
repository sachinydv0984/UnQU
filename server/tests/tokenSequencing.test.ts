import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { Sequence } from '../src/models/sequence.model.js';
import { ProcessLog } from '../src/models/processLog.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeTenant() {
  seq += 1;
  const user = await User.create({
    name: `User ${seq}`,
    email: `seq${seq}@example.com`,
    passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `Org ${seq}`,
    slug: `seq-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { user, org, token };
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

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
    steps: [{ key: 'a', name: 'A', position: 0, estimatedDurationSec: 60, enabled: true, counterIds: [] }],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  return { ...t, event, workflow, version };
}

const issue = (token: string, eventId: Types.ObjectId) =>
  request(app).post(`/api/v1/events/${eventId}/tickets`).set(auth(token)).send({});

describe('token sequencing hardening (UNQU-403)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('DB indexes exist: unique (eventId,token), FIFO compound, processlog indexes', async () => {
    // collections materialize on first write — force index build first
    await Ticket.createIndexes();
    await ProcessLog.createIndexes();
    const ticketIdx = (await Ticket.collection.listIndexes().toArray()) as {
      key: Record<string, number>;
      unique?: boolean;
    }[];
    const uniq = ticketIdx.find(
      (i) => i.unique && JSON.stringify(i.key) === JSON.stringify({ eventId: 1, token: 1 }),
    );
    expect(uniq).toBeTruthy();
    const fifo = ticketIdx.find(
      (i) =>
        JSON.stringify(i.key) ===
        JSON.stringify({ eventId: 1, currentStepKey: 1, status: 1, stepEnteredAt: 1, sequence: 1 }),
    );
    expect(fifo).toBeTruthy();
    const logIdx = (await ProcessLog.collection.listIndexes().toArray()) as {
      key: Record<string, number>;
    }[];
    expect(logIdx.some((i) => JSON.stringify(i.key) === JSON.stringify({ ticketId: 1, occurredAt: 1 }))).toBe(true);
  });

  it('25 concurrent issues on fresh event → 25 unique sequences/tokens, counter=25', async () => {
    const { token, event } = await makeIssuable();
    const results = await Promise.all(Array.from({ length: 25 }, () => issue(token, event._id)));
    expect(results.every((r) => r.status === 201)).toBe(true);
    const tickets = results.map((r) => r.body.data.ticket);
    const sequences = tickets.map((t) => t.sequence).sort((a, b) => a - b);
    expect(sequences).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    const tokens = new Set(tickets.map((t) => t.token));
    expect(tokens.size).toBe(25);
    for (const t of tickets) {
      expect(t.token).toBe(`TKT-${t.sequence}`);
    }
    const seqDoc = await Sequence.findById(`event:${event._id}:token`);
    expect(seqDoc?.value).toBe(25);
    expect(await Ticket.countDocuments({ eventId: event._id })).toBe(25);
    expect(await ProcessLog.countDocuments({ eventId: event._id, action: 'ticket.issue' })).toBe(25);
  }, 20000); // 25 parallel txns can exceed the 5s default under full-suite load

  it('concurrent issues across 3 events → independent counters, same numeric suffixes allowed', async () => {
    const [a, b, c] = await Promise.all([makeIssuable('AAA'), makeIssuable('BBB'), makeIssuable('CCC')]);
    const results = await Promise.all([
      ...Array.from({ length: 4 }, () => issue(a.token, a.event._id)),
      ...Array.from({ length: 4 }, () => issue(b.token, b.event._id)),
      ...Array.from({ length: 4 }, () => issue(c.token, c.event._id)),
    ]);
    expect(results.every((r) => r.status === 201)).toBe(true);
    for (const t of [a, b, c]) {
      const tickets = await Ticket.find({ eventId: t.event._id }).sort({ sequence: 1 });
      expect(tickets.map((x) => x.sequence)).toEqual([1, 2, 3, 4]);
      const seqDoc = await Sequence.findById(`event:${t.event._id}:token`);
      expect(seqDoc?.value).toBe(4);
    }
    // identical numeric suffix across events is legal — uniqueness is (eventId, token)
    const all = await Ticket.find({ token: { $in: ['AAA-1', 'BBB-1', 'CCC-1'] } });
    expect(all).toHaveLength(3);
  });

  it('txn abort after sequence $inc leaves NO partial state (no ticket, no log, counter rolled back)', async () => {
    const { token, event } = await makeIssuable();
    const spy = vi.spyOn(ProcessLog, 'create').mockRejectedValueOnce(new Error('forced log failure'));
    const res = await issue(token, event._id);
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(await Ticket.countDocuments({ eventId: event._id })).toBe(0);
    expect(await ProcessLog.countDocuments({ eventId: event._id })).toBe(0);
    // sequence document must not exist — the $inc rolled back with the txn
    expect(await Sequence.findById(`event:${event._id}:token`)).toBeNull();
    // retry after failure succeeds cleanly
    const retry = await issue(token, event._id);
    expect(retry.status).toBe(201);
    expect(retry.body.data.ticket.token).toBe('TKT-1');
  });

  it('txn abort at Ticket.create leaves no sequence/log residue', async () => {
    const { token, event } = await makeIssuable();
    const spy = vi.spyOn(Ticket, 'create').mockRejectedValueOnce(new Error('forced ticket failure'));
    const res = await issue(token, event._id);
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(await Ticket.countDocuments({ eventId: event._id })).toBe(0);
    expect(await ProcessLog.countDocuments({ eventId: event._id })).toBe(0);
    expect(await Sequence.findById(`event:${event._id}:token`)).toBeNull();
  });

  it('tokenPrefix change: existing tokens keep old prefix; new tokens use new prefix; sequence continues', async () => {
    const { token, event } = await makeIssuable('OLD');
    const t1 = (await issue(token, event._id)).body.data.ticket;
    expect(t1.token).toBe('OLD-1');

    // prefix is mutable via PATCH (documented behavior)
    const patch = await request(app)
      .patch(`/api/v1/events/${event._id}`)
      .set(auth(token))
      .send({ tokenPrefix: 'NEW' });
    expect(patch.status).toBe(200);

    const t2 = (await issue(token, event._id)).body.data.ticket;
    expect(t2.token).toBe('NEW-2'); // sequence continues, new prefix
    const old = await Ticket.findById(t1.id);
    expect(old?.token).toBe('OLD-1'); // historical token immutable
  });
});
