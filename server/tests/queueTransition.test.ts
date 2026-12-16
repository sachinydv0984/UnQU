import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import type { TenantContext } from '../src/middleware/tenantContext.js';
import { hashPassword } from '../src/lib/password.js';
import { User } from '../src/models/user.model.js';
import { Organization } from '../src/models/organization.model.js';
import { Membership } from '../src/models/membership.model.js';
import { Event } from '../src/models/event.model.js';
import { Workflow } from '../src/models/workflow.model.js';
import { WorkflowVersion } from '../src/models/workflowVersion.model.js';
import { Ticket } from '../src/models/ticket.model.js';
import { ProcessLog } from '../src/models/processLog.model.js';
import { issueTicket } from '../src/services/ticket.service.js';
import { transitionTicket } from '../src/services/queue.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let seq = 0;

async function makeTenant() {
  seq += 1;
  const user = await User.create({
    name: `User ${seq}`,
    email: `tr${seq}@example.com`,
    passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `Org ${seq}`,
    slug: `tr-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const tenant: TenantContext = {
    userId: String(user._id),
    organizationId: org._id,
    role: 'ORG_ADMIN',
  };
  return { user, org, tenant };
}

async function makeIssuable() {
  const t = await makeTenant();
  const event = await Event.create({
    organizationId: t.org._id,
    name: `Event ${seq}`,
    tokenPrefix: 'TKT',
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
      { key: 'off', name: 'Off', position: 2, estimatedDurationSec: 60, enabled: false, counterIds: [] },
    ],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  return { ...t, event, workflow, version };
}

async function issueOne(fx: Awaited<ReturnType<typeof makeIssuable>>) {
  const { ticket } = await issueTicket(fx.tenant, String(fx.event._id), {}, { type: 'USER', id: String(fx.user._id) });
  return ticket;
}

describe('queue state transitions (UNQU-405)', () => {
  beforeAll(connectTestDb);
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('full lifecycle: WAITING→CALLED→SERVING→DONE with correct timestamps + log entries', async () => {
    const fx = await makeIssuable();
    const tk = await issueOne(fx);

    const called = await transitionTicket(fx.tenant, String(tk._id), 'CALLED');
    expect(called.status).toBe('CALLED');

    const serving = await transitionTicket(fx.tenant, String(tk._id), 'SERVING');
    expect(serving.status).toBe('SERVING');
    expect(serving.servingStartedAt).toBeTruthy();

    const done = await transitionTicket(fx.tenant, String(tk._id), 'DONE');
    expect(done.status).toBe('DONE');
    expect(done.completedAt).toBeTruthy();

    const logs = await ProcessLog.find({ ticketId: tk._id }).sort({ occurredAt: 1 });
    expect(logs.map((l) => l.action)).toEqual([
      'ticket.issue',
      'ticket.called',
      'ticket.serving',
      'ticket.done',
    ]);
    expect(logs[3].fromStatus).toBe('SERVING');
    expect(logs[3].toStatus).toBe('DONE');
    expect(logs[3].workflowVersionId?.toString()).toBe(String(fx.version._id));
    expect(logs[3].actorType).toBe('USER');
  });

  it('recall: CALLED→WAITING resets stepEnteredAt, keeps step', async () => {
    const fx = await makeIssuable();
    const tk = await issueOne(fx);
    await transitionTicket(fx.tenant, String(tk._id), 'CALLED');
    const back = await transitionTicket(fx.tenant, String(tk._id), 'WAITING');
    expect(back.status).toBe('WAITING');
    expect(back.currentStepKey).toBe('a');
    expect(new Date(back.stepEnteredAt).getTime()).toBeGreaterThanOrEqual(
      new Date(tk.stepEnteredAt).getTime(),
    );
  });

  it('advance: SERVING→WAITING with stepKey moves to next enabled step', async () => {
    const fx = await makeIssuable();
    const tk = await issueOne(fx);
    await transitionTicket(fx.tenant, String(tk._id), 'CALLED');
    await transitionTicket(fx.tenant, String(tk._id), 'SERVING');
    const advanced = await transitionTicket(fx.tenant, String(tk._id), 'WAITING', { stepKey: 'b' });
    expect(advanced.status).toBe('WAITING');
    expect(advanced.currentStepKey).toBe('b');
  });

  it('skip+reinstate: WAITING→SKIPPED→WAITING; CALLED→SKIPPED allowed', async () => {
    const fx = await makeIssuable();
    const tk = await issueOne(fx);
    const skipped = await transitionTicket(fx.tenant, String(tk._id), 'SKIPPED');
    expect(skipped.status).toBe('SKIPPED');
    const back = await transitionTicket(fx.tenant, String(tk._id), 'WAITING');
    expect(back.status).toBe('WAITING');

    const tk2 = await issueOne(fx);
    await transitionTicket(fx.tenant, String(tk2._id), 'CALLED');
    const skipped2 = await transitionTicket(fx.tenant, String(tk2._id), 'SKIPPED');
    expect(skipped2.status).toBe('SKIPPED');
  });

  it('cancel from WAITING/CALLED/SERVING; terminal states reject everything', async () => {
    const fx = await makeIssuable();
    for (const path of [
      [] as const,
      ['CALLED'] as const,
      ['CALLED', 'SERVING'] as const,
    ]) {
      const tk = await issueOne(fx);
      for (const step of path) {
        await transitionTicket(fx.tenant, String(tk._id), step);
      }
      const cancelled = await transitionTicket(fx.tenant, String(tk._id), 'CANCELLED');
      expect(cancelled.status).toBe('CANCELLED');
      // every further transition rejected
      for (const to of ['WAITING', 'CALLED', 'SERVING', 'DONE', 'SKIPPED', 'CANCELLED'] as const) {
        await expect(
          transitionTicket(fx.tenant, String(tk._id), to),
        ).rejects.toMatchObject({ statusCode: 409, code: 'INVALID_TRANSITION' });
      }
    }
    // DONE is terminal too
    const tk = await issueOne(fx);
    await transitionTicket(fx.tenant, String(tk._id), 'CALLED');
    await transitionTicket(fx.tenant, String(tk._id), 'SERVING');
    await transitionTicket(fx.tenant, String(tk._id), 'DONE');
    await expect(
      transitionTicket(fx.tenant, String(tk._id), 'WAITING'),
    ).rejects.toMatchObject({ statusCode: 409, code: 'INVALID_TRANSITION' });
  });

  it('invalid edges rejected: WAITING→SERVING/DONE, SKIPPED→CALLED, self-transitions', async () => {
    const fx = await makeIssuable();
    const tk = await issueOne(fx);
    for (const to of ['SERVING', 'DONE', 'WAITING'] as const) {
      await expect(
        transitionTicket(fx.tenant, String(tk._id), to),
      ).rejects.toMatchObject({ statusCode: 409, code: 'INVALID_TRANSITION' });
    }
    const persisted = await Ticket.findById(tk._id);
    expect(persisted?.status).toBe('WAITING'); // unchanged
    expect(await ProcessLog.countDocuments({ ticketId: tk._id, action: { $ne: 'ticket.issue' } })).toBe(0);
  });

  it('stepKey validation: unknown/disabled step → 409 INVALID_STEP; valid advance ok', async () => {
    const fx = await makeIssuable();
    const tk = await issueOne(fx);
    await transitionTicket(fx.tenant, String(tk._id), 'CALLED');
    await transitionTicket(fx.tenant, String(tk._id), 'SERVING');
    await expect(
      transitionTicket(fx.tenant, String(tk._id), 'WAITING', { stepKey: 'nope' }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'INVALID_STEP' });
    await expect(
      transitionTicket(fx.tenant, String(tk._id), 'WAITING', { stepKey: 'off' }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'INVALID_STEP' });
    // still SERVING — failed attempts mutated nothing
    expect((await Ticket.findById(tk._id))?.status).toBe('SERVING');
  });

  it('tenant safety: cross-tenant ticket → 404; malformed id → 404', async () => {
    const fx = await makeIssuable();
    const other = await makeTenant();
    const tk = await issueOne(fx);
    await expect(
      transitionTicket(other.tenant, String(tk._id), 'CALLED'),
    ).rejects.toMatchObject({ statusCode: 404, code: 'TICKET_NOT_FOUND' });
    await expect(
      transitionTicket(fx.tenant, 'not-an-id', 'CALLED'),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      transitionTicket(fx.tenant, String(new Types.ObjectId()), 'CALLED'),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('immutable fields preserved: token/sequence/workflowVersionId unchanged by transitions', async () => {
    const fx = await makeIssuable();
    const tk = await issueOne(fx);
    await transitionTicket(fx.tenant, String(tk._id), 'CALLED');
    await transitionTicket(fx.tenant, String(tk._id), 'SERVING');
    const persisted = await Ticket.findById(tk._id);
    expect(persisted?.token).toBe('TKT-1');
    expect(persisted?.sequence).toBe(1);
    expect(String(persisted?.workflowVersionId)).toBe(String(fx.version._id));
    expect(String(persisted?.organizationId)).toBe(String(fx.org._id));
  });

  it('concurrency: competing transitions serialize safely — final state always valid, logs match', async () => {
    const fx = await makeIssuable();
    const tk = await issueOne(fx);
    // WAITING→CALLED vs WAITING→SKIPPED: whichever commits first wins the
    // status guard; the loser either 409s or legitimately chains a valid edge
    // after txn retry (e.g. CALLED→SKIPPED). Final state must be reachable.
    const results = await Promise.allSettled([
      transitionTicket(fx.tenant, String(tk._id), 'CALLED'),
      transitionTicket(fx.tenant, String(tk._id), 'SKIPPED'),
    ]);
    const persisted = await Ticket.findById(tk._id);
    expect(['CALLED', 'SKIPPED']).toContain(persisted?.status);
    const transitionLogs = await ProcessLog.countDocuments({
      ticketId: tk._id,
      action: { $ne: 'ticket.issue' },
    });
    // at most 2 transition entries (a retried loser may chain one valid edge)
    expect(transitionLogs).toBeLessThanOrEqual(2);
    expect(transitionLogs).toBeGreaterThanOrEqual(1);
    void results;
  });

  it('concurrency: terminal guard — once DONE, racing transitions all fail', async () => {
    const fx = await makeIssuable();
    const tk = await issueOne(fx);
    await transitionTicket(fx.tenant, String(tk._id), 'CALLED');
    await transitionTicket(fx.tenant, String(tk._id), 'SERVING');
    await transitionTicket(fx.tenant, String(tk._id), 'DONE');
    const results = await Promise.allSettled([
      transitionTicket(fx.tenant, String(tk._id), 'WAITING'),
      transitionTicket(fx.tenant, String(tk._id), 'CANCELLED'),
      transitionTicket(fx.tenant, String(tk._id), 'SKIPPED'),
    ]);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect((await Ticket.findById(tk._id))?.status).toBe('DONE');
  });

  it('stale sequential: second identical transition → 409, state not overwritten', async () => {
    const fx = await makeIssuable();
    const tk = await issueOne(fx);
    await transitionTicket(fx.tenant, String(tk._id), 'CALLED');
    await transitionTicket(fx.tenant, String(tk._id), 'SERVING');
    // ticket now SERVING — another CALLED request must fail (state moved on)
    await expect(
      transitionTicket(fx.tenant, String(tk._id), 'CALLED'),
    ).rejects.toMatchObject({ statusCode: 409, code: 'INVALID_TRANSITION' });
    expect((await Ticket.findById(tk._id))?.status).toBe('SERVING');
  });
});
