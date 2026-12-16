import { Types } from 'mongoose';
import mongoose from 'mongoose';
import { HttpError } from '../middleware/errorHandler.js';
import { tenantOrgFilter } from '../lib/tenantScope.js';
import type { TenantContext } from '../middleware/tenantContext.js';
import { hasActiveCounterAssignment } from './assignment.service.js';
import { ProcessLog } from '../models/processLog.model.js';
import { Counter } from '../models/counter.model.js';
import { Ticket, type TicketStatus } from '../models/ticket.model.js';
import { WorkflowVersion, type WorkflowVersionDocument } from '../models/workflowVersion.model.js';

/**
 * Queue snapshot (UNQU-404) — QUEUE_ENGINE §4/§11, API_DESIGN queue row.
 *
 * Position is COMPUTED, never stored (DS-02): rank of a WAITING ticket among
 * WAITING tickets of the same event+step ordered by `(stepEnteredAt, sequence)`.
 *
 * Implementation: ONE indexed find (projection only, sorted by the FIFO index)
 * then O(n) rank assignment in memory. `$setWindowFields` was rejected —
 * `$documentNumber` requires a single-element sortBy and cannot express the
 * compound FIFO key `(stepEnteredAt, sequence)`; a string-concat sort key was
 * rejected as fragile. The DB remains the source of truth; ranking is pure
 * arithmetic over an already-sorted result set.
 *
 * Consistency: ordinary read — ranks derive from a single query's snapshot;
 * concurrent issuance may or may not appear, never corrupts ordering.
 */
export async function getQueueSnapshot(tenant: TenantContext, eventId: string) {
  const rows = await Ticket.find(
    {
      eventId: new Types.ObjectId(eventId),
      ...tenantOrgFilter(tenant),
      status: 'WAITING',
    },
    { token: 1, sequence: 1, currentStepKey: 1, stepEnteredAt: 1, issuedAt: 1, customerRef: 1 },
  )
    .sort({ currentStepKey: 1, stepEnteredAt: 1, sequence: 1 })
    .lean();

  const steps = new Map<string, { stepKey: string; waiting: Record<string, unknown>[] }>();
  for (const t of rows) {
    let step = steps.get(t.currentStepKey);
    if (!step) {
      step = { stepKey: t.currentStepKey, waiting: [] };
      steps.set(t.currentStepKey, step);
    }
    step.waiting.push({
      id: String(t._id),
      token: t.token,
      sequence: t.sequence,
      position: step.waiting.length + 1,
      stepEnteredAt: t.stepEnteredAt,
      issuedAt: t.issuedAt,
      customerRef: t.customerRef ?? null,
    });
  }
  return [...steps.values()].sort((a, b) => a.stepKey.localeCompare(b.stepKey));
}

// ---------------------------------------------------------------------------
// State-transition engine (UNQU-405) — QUEUE_DOMAIN_MODEL §5.1 / QUEUE_ENGINE §5.
// Reusable by UNQU-406–410; no HTTP route owns it yet (per-op endpoints land
// with those tasks). A-02 note: ticket update + ProcessLog run in ONE
// transaction (same pattern as issuance/publish); UNQU-411 owns the final
// concurrency-stress verification of this boundary.
// ---------------------------------------------------------------------------

/** Approved edges — QUEUE_ENGINE §5 state diagram. */
export const TICKET_TRANSITIONS: Record<TicketStatus, readonly TicketStatus[]> = {
  WAITING: ['CALLED', 'SKIPPED', 'CANCELLED'],
  CALLED: ['SERVING', 'WAITING', 'SKIPPED', 'CANCELLED'],
  SERVING: ['WAITING', 'DONE', 'CANCELLED'],
  SKIPPED: ['WAITING'],
  DONE: [],
  CANCELLED: [],
};

export interface TransitionOptions {
  /** New step key — only meaningful for →WAITING (advance/recall/reinstate). */
  stepKey?: string;
  counterId?: string;
  metadata?: Record<string, unknown>;
  /**
   * Require the ticket's CURRENT status to equal this value (UNQU-407 recall:
   * only CALLED may recall — SERVING→WAITING is the UNQU-409 advance edge).
   * Evaluated on the transaction-read document, so it is race-safe.
   */
  expectedFrom?: TicketStatus;
}

async function runTicketTransition(
  session: mongoose.ClientSession,
  tenant: TenantContext,
  ticketId: string,
  to: TicketStatus,
  opts: TransitionOptions,
) {
  const ticket = await Ticket.findOne({
    _id: ticketId,
    ...tenantOrgFilter(tenant),
  }).session(session);
  if (!ticket) {
    throw new HttpError(404, 'TICKET_NOT_FOUND', 'Ticket not found');
  }

  const from = ticket.status as TicketStatus;
  if (opts.expectedFrom !== undefined && from !== opts.expectedFrom) {
    throw new HttpError(
      409,
      'INVALID_TRANSITION',
      `Ticket is ${from}, expected ${opts.expectedFrom}`,
    );
  }
  if (!TICKET_TRANSITIONS[from]?.includes(to)) {
    throw new HttpError(
      409,
      'INVALID_TRANSITION',
      `Cannot transition ticket from ${from} to ${to}`,
    );
  }

  // Pinned version supplies step validation + workflowId for the log.
  const version = await WorkflowVersion.findOne({
    _id: ticket.workflowVersionId,
    ...tenantOrgFilter(tenant),
  }).session(session);
  if (!version) {
    throw new HttpError(409, 'PINNED_VERSION_MISSING', 'Ticket workflow version not found');
  }
  if (opts.stepKey !== undefined) {
    const step = version.steps.find((s) => s.key === opts.stepKey);
    if (!step || !step.enabled) {
      throw new HttpError(409, 'INVALID_STEP', 'Target step does not exist or is disabled');
    }
  }

  const now = new Date();
  const $set: Record<string, unknown> = { status: to };
  if (to === 'WAITING') {
    $set.stepEnteredAt = now; // re-entry semantics (lifecycle doc)
    if (opts.stepKey !== undefined) $set.currentStepKey = opts.stepKey;
  } else if (to === 'SERVING') {
    $set.servingStartedAt = now;
  } else if (to === 'DONE') {
    $set.completedAt = now;
  }

  // Conditional write: expected status enforced at mutation time — a
  // concurrent transition makes this match 0 docs → classify below.
  const updated = await Ticket.findOneAndUpdate(
    { _id: ticket._id, ...tenantOrgFilter(tenant), status: from },
    { $set },
    { new: true, session },
  );
  if (!updated) {
    throw new HttpError(
      409,
      'INVALID_TRANSITION',
      'Ticket state changed concurrently; retry the operation',
    );
  }

  await ProcessLog.create(
    [
      {
        organizationId: tenant.organizationId,
        ticketId: ticket._id,
        eventId: ticket.eventId,
        workflowId: version.workflowId,
        workflowVersionId: ticket.workflowVersionId,
        stepKey: (updated.currentStepKey as string) ?? ticket.currentStepKey,
        fromStatus: from,
        toStatus: to,
        action: `ticket.${to.toLowerCase()}`,
        actorType: 'USER',
        actorId: new mongoose.Types.ObjectId(String(tenant.userId)),
        counterId: opts.counterId ? new Types.ObjectId(opts.counterId) : undefined,
        occurredAt: now,
        metadata: opts.metadata,
      },
    ],
    { session },
  );

  return updated;
}

export async function transitionTicket(
  tenant: TenantContext,
  ticketId: string,
  to: TicketStatus,
  opts: TransitionOptions = {},
  /** Optional caller-managed session (UNQU-406 call-next shares one txn). */
  existingSession?: mongoose.ClientSession,
) {
  if (!Types.ObjectId.isValid(ticketId)) {
    throw new HttpError(404, 'TICKET_NOT_FOUND', 'Ticket not found');
  }
  if (existingSession) {
    return runTicketTransition(existingSession, tenant, ticketId, to, opts);
  }
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() =>
      runTicketTransition(session, tenant, ticketId, to, opts),
    );
  } finally {
    await session.endSession();
  }
}

// ---------------------------------------------------------------------------
// Call-next (UNQU-406) — QUEUE_ENGINE §7/§9, BR-Q-04.
// ---------------------------------------------------------------------------

/**
 * Atomic FIFO claim: inside ONE transaction — resolve counter → scan WAITING
 * candidates in (stepEnteredAt, sequence) order → first ticket whose step is
 * covered by BOTH counter.stepKeys AND the pinned version step's counterIds →
 * transitionTicket→CALLED on the shared session. A concurrent claim on the
 * same ticket causes a write conflict → transient retry → the callback
 * re-selects the NEXT candidate (BR-Q-04 "loser retries next candidate").
 * ProcessLog written once by the transition engine — never duplicated.
 *
 * UNQU-507 / BR-Q-10 — counter-level operator authorization.
 *
 * Formula: `queue:operate` (route middleware) AND — for OPERATOR role only —
 * an ACTIVE OperatorAssignment to the relevant counter, checked live inside
 * the operation's transaction (revocation effective for any op whose txn
 * snapshot post-dates the revoke commit; an already-in-flight txn may
 * legitimately complete — documented snapshot semantics).
 *
 * ORG_ADMIN bypasses the assignment check: admins manage counters and are not
 * operators (ENTITY_CATALOG authz split). The check is deliberately NOT
 * applied to read paths (queue snapshot stays queue:read).
 */
async function assertCounterAccess(
  session: mongoose.ClientSession,
  tenant: TenantContext,
  counterId: string,
) {
  if (tenant.role !== 'OPERATOR') return;
  const ok = await hasActiveCounterAssignment(
    tenant,
    String(tenant.userId),
    counterId,
    session,
  );
  if (!ok) {
    throw new HttpError(
      403,
      'COUNTER_NOT_ASSIGNED',
      'Operator is not assigned to this counter',
    );
  }
}

/**
 * Ticket ops have no counterId in the route — the trusted counter context is
 * the counter that CLAIMED the ticket: the latest `ticket.called` ProcessLog
 * entry (call-next always writes counterId). A CALLED/SERVING ticket without
 * such a log is anomalous → OPERATOR denied (cannot verify assignment).
 */
async function assertTicketCounterAccess(
  session: mongoose.ClientSession,
  tenant: TenantContext,
  ticketId: string,
) {
  if (tenant.role !== 'OPERATOR') return;
  const log = await ProcessLog.findOne({
    ticketId,
    action: 'ticket.called',
    counterId: { $exists: true, $ne: null },
  })
    .sort({ occurredAt: -1, _id: -1 })
    .session(session)
    .select('counterId')
    .lean();
  if (!log?.counterId) {
    throw new HttpError(
      403,
      'COUNTER_NOT_ASSIGNED',
      'Operator is not assigned to this counter',
    );
  }
  await assertCounterAccess(session, tenant, String(log.counterId));
}

/** Shared docstring for runCallNext follows the helpers above. */
async function runCallNext(
  session: mongoose.ClientSession,
  tenant: TenantContext,
  counterId: string,
) {
  const counter = await Counter.findOne({
    _id: counterId,
    ...tenantOrgFilter(tenant),
  }).session(session);
  if (!counter) {
    throw new HttpError(404, 'COUNTER_NOT_FOUND', 'Counter not found');
  }
  if (counter.status !== 'active') {
    throw new HttpError(409, 'COUNTER_DISABLED', 'Counter is disabled');
  }
  if (counter.stepKeys.length === 0) {
    throw new HttpError(409, 'QUEUE_EMPTY', 'No eligible tickets for this counter');
  }
  // UNQU-507: OPERATOR must hold an active assignment to THIS counter.
  await assertCounterAccess(session, tenant, counterId);

  // Candidates: WAITING tickets of the counter's event at covered steps,
  // FIFO order. Projection keeps the scan cheap; version eligibility is
  // checked per candidate with a per-version cache.
  const candidates = await Ticket.find(
    {
      eventId: counter.eventId,
      ...tenantOrgFilter(tenant),
      status: 'WAITING',
      currentStepKey: { $in: counter.stepKeys },
    },
    { workflowVersionId: 1, currentStepKey: 1 },
  )
    .sort({ stepEnteredAt: 1, sequence: 1 })
    .session(session)
    .lean();

  const versionCache = new Map<string, WorkflowVersionDocument | null>();
  for (const cand of candidates) {
    const vid = String(cand.workflowVersionId);
    if (!versionCache.has(vid)) {
      versionCache.set(
        vid,
        await WorkflowVersion.findOne({
          _id: cand.workflowVersionId,
          ...tenantOrgFilter(tenant),
        }).session(session),
      );
    }
    const version = versionCache.get(vid);
    const step = version?.steps.find((s) => s.key === cand.currentStepKey);
    // Both sides must agree (REQ-WF-006 + BR-CO-04): step enabled in the
    // ticket's pinned version AND this counter listed in counterIds.
    if (!step || !step.enabled || !step.counterIds.some((id) => String(id) === counterId)) {
      continue;
    }
    const claimed = await transitionTicket(
      tenant,
      String(cand._id),
      'CALLED',
      {
        counterId,
        metadata: { callNext: true, counterCode: counter.code },
      },
      session,
    );
    return { ticket: claimed, counter };
  }
  throw new HttpError(409, 'QUEUE_EMPTY', 'No eligible tickets for this counter');
}

export async function callNext(
  tenant: TenantContext,
  counterId: string,
  existingSession?: mongoose.ClientSession,
) {
  if (!Types.ObjectId.isValid(counterId)) {
    throw new HttpError(404, 'COUNTER_NOT_FOUND', 'Counter not found');
  }
  if (existingSession) {
    return runCallNext(existingSession, tenant, counterId);
  }
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => runCallNext(session, tenant, counterId));
  } finally {
    await session.endSession();
  }
}

/**
 * Recall (UNQU-407) — CALLED→WAITING via the transition engine. Recalled
 * tickets re-enter at the BACK of the step queue (stepEnteredAt resets —
 * engine re-entry semantics; front-of-queue recall policy = open product
 * detail, see ambiguity register). Only CALLED tickets may recall — guarded
 * atomically via expectedFrom inside the transaction.
 */
async function runRecallTicket(
  session: mongoose.ClientSession,
  tenant: TenantContext,
  ticketId: string,
) {
  // UNQU-507: OPERATOR needs active assignment to the ticket's calling counter.
  await assertTicketCounterAccess(session, tenant, ticketId);
  return transitionTicket(tenant, ticketId, 'WAITING', {
    expectedFrom: 'CALLED',
    metadata: { recall: true },
  }, session);
}

export async function recallTicket(
  tenant: TenantContext,
  ticketId: string,
  existingSession?: mongoose.ClientSession,
) {
  if (existingSession) {
    return runRecallTicket(existingSession, tenant, ticketId);
  }
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => runRecallTicket(session, tenant, ticketId));
  } finally {
    await session.endSession();
  }
}

/**
 * Serve (UNQU-410) — CALLED→SERVING via the transition engine; sets
 * `servingStartedAt`. Only CALLED tickets may be served (expectedFrom guard).
 */
async function runServeTicket(
  session: mongoose.ClientSession,
  tenant: TenantContext,
  ticketId: string,
) {
  await assertTicketCounterAccess(session, tenant, ticketId);
  return transitionTicket(tenant, ticketId, 'SERVING', {
    expectedFrom: 'CALLED',
    metadata: { serve: true },
  }, session);
}

export async function serveTicket(
  tenant: TenantContext,
  ticketId: string,
  existingSession?: mongoose.ClientSession,
) {
  if (existingSession) {
    return runServeTicket(existingSession, tenant, ticketId);
  }
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => runServeTicket(session, tenant, ticketId));
  } finally {
    await session.endSession();
  }
}

/**
 * Service completion (UNQU-409) — QUEUE_ENGINE §6/§7, API_DESIGN complete row.
 * One transaction: tenant-scoped ticket (must be SERVING) → pinned
 * WorkflowVersion → next enabled step by `position` (skipping disabled, never
 * array order) → transitionTicket→WAITING(stepKey) or →DONE on the shared
 * session. Current step missing from the pinned version = data-integrity
 * error (409 CURRENT_STEP_NOT_FOUND), never silent DONE.
 */
async function runCompleteTicket(
  session: mongoose.ClientSession,
  tenant: TenantContext,
  ticketId: string,
) {
  const ticket = await Ticket.findOne({
    _id: ticketId,
    ...tenantOrgFilter(tenant),
  }).session(session);
  if (!ticket) {
    throw new HttpError(404, 'TICKET_NOT_FOUND', 'Ticket not found');
  }
  // UNQU-507: OPERATOR needs active assignment to the ticket's calling counter.
  await assertTicketCounterAccess(session, tenant, ticketId);
  if (ticket.status !== 'SERVING') {
    throw new HttpError(
      409,
      'INVALID_TRANSITION',
      `Cannot complete ticket in ${ticket.status} state`,
    );
  }
  const version = await WorkflowVersion.findOne({
    _id: ticket.workflowVersionId,
    ...tenantOrgFilter(tenant),
  }).session(session);
  if (!version) {
    throw new HttpError(409, 'PINNED_VERSION_MISSING', 'Ticket workflow version not found');
  }
  const current = version.steps.find((s) => s.key === ticket.currentStepKey);
  if (!current) {
    throw new HttpError(
      409,
      'CURRENT_STEP_NOT_FOUND',
      'Ticket current step is absent from its pinned workflow version',
    );
  }
  const next = version.steps
    .filter((s) => s.enabled && s.position > current.position)
    .sort((a, b) => a.position - b.position)[0];

  const metadata = {
    complete: true,
    fromStep: ticket.currentStepKey,
    ...(next ? { toStep: next.key } : {}),
  };
  if (next) {
    return transitionTicket(
      tenant,
      ticketId,
      'WAITING',
      { stepKey: next.key, expectedFrom: 'SERVING', metadata },
      session,
    );
  }
  return transitionTicket(
    tenant,
    ticketId,
    'DONE',
    { expectedFrom: 'SERVING', metadata },
    session,
  );
}

export async function completeTicket(
  tenant: TenantContext,
  ticketId: string,
  existingSession?: mongoose.ClientSession,
) {
  if (!Types.ObjectId.isValid(ticketId)) {
    throw new HttpError(404, 'TICKET_NOT_FOUND', 'Ticket not found');
  }
  if (existingSession) {
    return runCompleteTicket(existingSession, tenant, ticketId);
  }
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => runCompleteTicket(session, tenant, ticketId));
  } finally {
    await session.endSession();
  }
}

// ---------------------------------------------------------------------------
// UNQU-805 / REQ-AN-005 — live queue statistics.
//
// LIVE current-state counts (NOT historical aggregates — UNQU-802/804 own
// those). One aggregation over Ticket grouped by (currentStepKey, status):
//
//   per step: { waiting, called, serving, skipped, done, cancelled }
//   totals:   same six counts across the event
//
// Semantics:
//  - "completed" = tickets CURRENTLY in DONE (terminal state, retained
//    currentStepKey = the step they finished on). This is a live count of
//    completed tickets, not a historical throughput rate.
//  - WAITING count here equals queue.snapshot waiting totals — same source.
//  - Non-atomic ordinary read (same consistency class as getQueueSnapshot).
//  - Tenant+event scoped; eventId validated as ObjectId; org via
//    tenantOrgFilter — caller (route/service) supplies verified tenant.
// ---------------------------------------------------------------------------

export interface StepQueueStats {
  stepKey: string;
  waiting: number;
  called: number;
  serving: number;
  skipped: number;
  done: number;
  cancelled: number;
  total: number;
}

export interface QueueStatistics {
  eventId: string;
  steps: StepQueueStats[];
  totals: Omit<StepQueueStats, 'stepKey'>;
}

const EMPTY_STATS = { waiting: 0, called: 0, serving: 0, skipped: 0, done: 0, cancelled: 0 };

export async function getQueueStatistics(
  tenant: TenantContext,
  eventId: string,
): Promise<QueueStatistics> {
  if (!Types.ObjectId.isValid(eventId)) {
    throw new HttpError(404, 'EVENT_NOT_FOUND', 'Event not found');
  }
  const rows = await Ticket.aggregate<{
    _id: { stepKey: string; status: TicketStatus };
    count: number;
  }>([
    {
      $match: {
        eventId: new Types.ObjectId(eventId),
        ...tenantOrgFilter(tenant),
      },
    },
    { $group: { _id: { stepKey: '$currentStepKey', status: '$status' }, count: { $sum: 1 } } },
  ]);

  const byStep = new Map<string, StepQueueStats>();
  const totals = { ...EMPTY_STATS, total: 0 };
  for (const r of rows) {
    const key = r._id.stepKey;
    let s = byStep.get(key);
    if (!s) {
      s = { stepKey: key, ...EMPTY_STATS, total: 0 };
      byStep.set(key, s);
    }
    const statusKey = r._id.status.toLowerCase() as keyof typeof EMPTY_STATS;
    s[statusKey] += r.count;
    s.total += r.count;
    totals[statusKey] += r.count;
    totals.total += r.count;
  }
  return {
    eventId,
    steps: [...byStep.values()].sort((a, b) => a.stepKey.localeCompare(b.stepKey)),
    totals,
  };
}
