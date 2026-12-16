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
import { WorkflowVersion, type IWorkflowStep } from '../src/models/workflowVersion.model.js';
import { Counter } from '../src/models/counter.model.js';
import { Ticket } from '../src/models/ticket.model.js';
import { ProcessLog } from '../src/models/processLog.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

/**
 * UNQU-313 — workflow changes with active tickets.
 *
 * Documented policy (ENTITY_RELATIONSHIPS.md / DATABASE_DESIGN.md):
 * `ticket.workflowVersionId` is an IMMUTABLE PIN — "pin never changes".
 * There is NO migration mechanism; new tickets pin the active version.
 * These tests prove that policy end-to-end at 100-ticket scale plus the
 * edge cases (draft/publish/activate/rollback while tickets are active).
 */

let app: Express;
let seq = 0;

async function makeTenant() {
  seq += 1;
  const user = await User.create({
    name: `User ${seq}`, email: `wt${seq}@example.com`, passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `Org ${seq}`, slug: `wt-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { user, org, token };
}

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const step = (key: string, position: number, enabled = true, counterIds: Types.ObjectId[] = []): IWorkflowStep => ({
  key, name: key.toUpperCase(), position, estimatedDurationSec: 60, enabled, counterIds,
});

/**
 * v1: a(0) → b(1), both enabled, counter serves both.
 * v2 (built in-test): a(0) → b(1 DISABLED) → c(2), counter serves all three.
 * A v1 ticket completing 'a' MUST still advance to 'b' (pinned), while a
 * v2 ticket MUST skip disabled 'b' and land on 'c'.
 */
async function makeSurvivalFixture() {
  const t = await makeTenant();
  const event = await Event.create({
    organizationId: t.org._id, name: `E${seq}`, tokenPrefix: 'TKT', status: 'active',
  });
  const workflow = await Workflow.create({
    organizationId: t.org._id, eventId: event._id, name: `W${seq}`, status: 'active',
  });
  const counter = await Counter.create({
    organizationId: t.org._id, eventId: event._id, name: 'C1', code: `C${seq}`,
    status: 'active', stepKeys: ['a', 'b', 'c'],
  });
  const cid = [counter._id];
  const v1 = await WorkflowVersion.create({
    organizationId: t.org._id, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
    steps: [step('a', 0, true, cid), step('b', 1, true, cid)],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: v1._id } });
  return { ...t, event, workflow, counter, v1 };
}

const post = (token: string, path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  request(app).post(path).set(auth(token)).set(headers).send(body);
const get = (token: string, path: string) => request(app).get(path).set(auth(token));
const patch = (token: string, path: string, body: unknown) =>
  request(app).patch(path).set(auth(token)).send(body);

const issueTicket = (token: string, eventId: Types.ObjectId) =>
  post(token, `/api/v1/events/${eventId}/tickets`);

interface TicketBaseline {
  id: string;
  token: string;
  sequence: number;
  workflowVersionId: string;
  currentStepKey: string;
  status: string;
  eventId: string;
  stepEnteredAt: string | null;
  issuedAt: string | null;
}

async function baseline(eventId: Types.ObjectId): Promise<TicketBaseline[]> {
  const docs = await Ticket.find({ eventId }).sort({ sequence: 1 }).lean();
  return docs.map((d) => ({
    id: String(d._id),
    token: d.token,
    sequence: d.sequence,
    workflowVersionId: String(d.workflowVersionId),
    currentStepKey: d.currentStepKey,
    status: d.status,
    eventId: String(d.eventId),
    stepEnteredAt: d.stepEnteredAt ? new Date(d.stepEnteredAt).toISOString() : null,
    issuedAt: d.issuedAt ? new Date(d.issuedAt).toISOString() : null,
  }));
}

async function currentState(eventId: Types.ObjectId): Promise<TicketBaseline[]> {
  return baseline(eventId);
}

describe('UNQU-313 workflow changes with active tickets', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('100 active tickets survive v1→v2 publish+activate; new issuance pins v2; pinned progression preserved', async () => {
    const f = await makeSurvivalFixture();

    // --- Issue 100 tickets through the real issuance API ---
    const issuedIds: string[] = [];
    for (let i = 0; i < 100; i++) {
      const res = await issueTicket(f.token, f.event._id);
      expect(res.status).toBe(201);
      issuedIds.push(res.body.data.ticket.id);
    }
    expect(new Set(issuedIds).size).toBe(100);

    const before = await baseline(f.event._id);
    expect(before).toHaveLength(100);
    expect(before.every((t) => t.workflowVersionId === String(f.v1._id))).toBe(true);
    expect(before.every((t) => t.status === 'WAITING')).toBe(true);
    expect(before.every((t) => t.currentStepKey === 'a')).toBe(true);
    // sequences are unique + contiguous 1..100
    expect(new Set(before.map((t) => t.sequence)).size).toBe(100);
    expect(Math.min(...before.map((t) => t.sequence))).toBe(1);
    expect(Math.max(...before.map((t) => t.sequence))).toBe(100);

    // --- Workflow change via production APIs: clone → modify → publish → activate ---
    const clone = await post(f.token, `/api/v1/workflows/${f.workflow._id}/versions`, {});
    expect(clone.status).toBe(201);
    const v2 = clone.body.data.version;
    expect(v2.versionNumber).toBe(2);
    expect(v2.status).toBe('DRAFT');
    // meaningful change: disable 'b', add 'c'
    const dis = await patch(f.token, `/api/v1/workflowversions/${v2.id}/steps/b`, { enabled: false });
    expect(dis.status).toBe(200);
    const add = await post(f.token, `/api/v1/workflowversions/${v2.id}/steps`, {
      key: 'c', name: 'Step C', estimatedDurationSec: 30, enabled: true, counterIds: [String(f.counter._id)],
    });
    expect(add.status).toBe(201);
    const pub = await post(f.token, `/api/v1/workflowversions/${v2.id}/publish`, {});
    expect(pub.status).toBe(200);
    expect(pub.body.data.version.status).toBe('PUBLISHED');
    const act = await post(f.token, `/api/v1/workflows/${f.workflow._id}/activate`, { versionId: v2.id });
    expect(act.status).toBe(200);

    // --- All 100 original tickets unchanged (field-by-field vs baseline) ---
    const after = await currentState(f.event._id);
    expect(after).toHaveLength(100);
    const byId = new Map(after.map((t) => [t.id, t]));
    for (const orig of before) {
      const now = byId.get(orig.id);
      expect(now, `ticket ${orig.id} missing`).toBeDefined();
      expect(now!.token).toBe(orig.token);
      expect(now!.sequence).toBe(orig.sequence);
      expect(now!.workflowVersionId).toBe(orig.workflowVersionId); // still v1
      expect(now!.currentStepKey).toBe(orig.currentStepKey);
      expect(now!.status).toBe(orig.status);
      expect(now!.eventId).toBe(orig.eventId);
      expect(now!.stepEnteredAt).toBe(orig.stepEnteredAt);
      expect(now!.issuedAt).toBe(orig.issuedAt);
    }
    // v2 is the active pointer; v1 doc still exists + PUBLISHED
    const wf = await Workflow.findById(f.workflow._id).lean();
    expect(String(wf!.activeVersionId)).toBe(v2.id);
    const v1doc = await WorkflowVersion.findById(f.v1._id).lean();
    expect(v1doc!.status).toBe('PUBLISHED');
    expect(v1doc!.steps).toHaveLength(2);

    // --- New issuance pins v2, sequence continues, no token collision ---
    const newRes = await issueTicket(f.token, f.event._id);
    expect(newRes.status).toBe(201);
    const newTicket = newRes.body.data.ticket;
    expect(newTicket.workflowVersionId ?? String((await Ticket.findById(newTicket.id).lean())!.workflowVersionId)).toBe(v2.id);
    const all = await Ticket.find({ eventId: f.event._id }).sort({ sequence: 1 }).lean();
    expect(all).toHaveLength(101);
    expect(all[100].sequence).toBe(101);
    expect(new Set(all.map((t) => t.token)).size).toBe(101);

    // --- Behavioral: v1-pinned ticket still progresses on v1 steps ---
    // Queue snapshot shows the 100 v1 tickets waiting at step 'a'.
    const queue = await get(f.token, `/api/v1/events/${f.event._id}/queue`);
    expect(queue.status).toBe(200);
    const stepA = queue.body.data.queue.find((q: { stepKey: string }) => q.stepKey === 'a');
    expect(stepA.waiting.length).toBeGreaterThanOrEqual(100);

    // call-next claims the head v1 ticket; serve + complete advances a→b (v1), NOT c.
    const cn = await post(f.token, `/api/v1/counters/${f.counter._id}/call-next`, {}, { 'Idempotency-Key': `k-${Date.now()}` });
    expect(cn.status).toBe(200);
    const claimedId = cn.body.data.ticket.id as string;
    expect(cn.body.data.ticket.workflowVersionId ?? String((await Ticket.findById(claimedId).lean())!.workflowVersionId)).toBe(String(f.v1._id));
    expect(cn.body.data.ticket.currentStepKey).toBe('a');

    const sv = await post(f.token, `/api/v1/tickets/${claimedId}/serve`, {});
    expect(sv.status).toBe(200);
    const cp = await post(f.token, `/api/v1/tickets/${claimedId}/complete`, {});
    expect(cp.status).toBe(200);
    const progressed = await Ticket.findById(claimedId).lean();
    expect(progressed!.currentStepKey).toBe('b'); // v1's next step — NOT v2's 'c'
    expect(String(progressed!.workflowVersionId)).toBe(String(f.v1._id));
    // v1 has no step 'c'; if progression had used v2, 'b' is disabled there and
    // the ticket would have been forced to 'c' or errored — it did neither.

    // ProcessLog integrity for the progressed ticket.
    const logs = await ProcessLog.find({ ticketId: progressed!._id }).sort({ createdAt: 1 }).lean();
    const actions = logs.map((l) => l.action);
    expect(actions).toEqual(expect.arrayContaining(['ticket.issue', 'ticket.called', 'ticket.serving', 'ticket.waiting']));
  }, 120_000);

  it('edge cases: invalid publish, published-version mutation, rollback — tickets unaffected', async () => {
    const f = await makeSurvivalFixture();
    // a few active tickets
    for (let i = 0; i < 5; i++) await issueTicket(f.token, f.event._id);
    const before = await baseline(f.event._id);
    expect(before).toHaveLength(5);

    // draft while tickets active → OK; publish INVALID draft (remove all steps) → 400
    const clone = await post(f.token, `/api/v1/workflows/${f.workflow._id}/versions`, {});
    const v2 = clone.body.data.version;
    await request(app).delete(`/api/v1/workflowversions/${v2.id}/steps/a`).set(auth(f.token));
    await request(app).delete(`/api/v1/workflowversions/${v2.id}/steps/b`).set(auth(f.token));
    const badPub = await post(f.token, `/api/v1/workflowversions/${v2.id}/publish`, {});
    expect(badPub.status).toBe(400);
    expect(badPub.body.error.code).toBe('WORKFLOW_VALIDATION_FAILED');

    // published v1 step mutation rejected while tickets exist → 409
    const mut = await patch(f.token, `/api/v1/workflowversions/${f.v1._id}/steps/a`, { name: 'HACK' });
    expect(mut.status).toBe(409);

    // rollback: re-activate v1 explicitly (pointer already v1 — use v2 published path instead)
    // publish a VALID v2 (re-add a step), activate it, then rollback to v1.
    const reAdd = await post(f.token, `/api/v1/workflowversions/${v2.id}/steps`, {
      key: 'a', name: 'A', estimatedDurationSec: 60, enabled: true, counterIds: [String(f.counter._id)],
    });
    expect(reAdd.status).toBe(201);
    await post(f.token, `/api/v1/workflowversions/${v2.id}/publish`, {});
    await post(f.token, `/api/v1/workflows/${f.workflow._id}/activate`, { versionId: v2.id });
    // rollback to v1
    const rb = await post(f.token, `/api/v1/workflows/${f.workflow._id}/activate`, { versionId: String(f.v1._id) });
    expect(rb.status).toBe(200);
    const wf = await Workflow.findById(f.workflow._id).lean();
    expect(String(wf!.activeVersionId)).toBe(String(f.v1._id));

    // tickets untouched through all of it
    const after = await currentState(f.event._id);
    expect(after).toHaveLength(5);
    const byId = new Map(after.map((t) => [t.id, t]));
    for (const orig of before) {
      const now = byId.get(orig.id)!;
      expect(now.workflowVersionId).toBe(orig.workflowVersionId);
      expect(now.currentStepKey).toBe(orig.currentStepKey);
      expect(now.status).toBe(orig.status);
    }
    // new issuance follows the rolled-back active version (v1)
    const n = await issueTicket(f.token, f.event._id);
    const nDoc = await Ticket.findById(n.body.data.ticket.id).lean();
    expect(String(nDoc!.workflowVersionId)).toBe(String(f.v1._id));
    expect(nDoc!.sequence).toBe(6);
  }, 60_000);
});
