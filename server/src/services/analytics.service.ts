import { Types } from 'mongoose';
import { ProcessLog } from '../models/processLog.model.js';
import { Ticket } from '../models/ticket.model.js';
import { Event } from '../models/event.model.js';
import { getQueueStatistics } from './queue.service.js';
import { tenantOrgFilter } from '../lib/tenantScope.js';
import { HttpError } from '../middleware/errorHandler.js';
import type { TenantContext } from '../middleware/tenantContext.js';

/**
 * UNQU-801 / REQ-AN-001 / REQ-QM-010 — actual processing time.
 *
 * Definition (PRD): processing time = serve-start → completion, derived
 * from ProcessLog timestamps — never stored, never estimated.
 *
 * Source events (written atomically by transitionTicket, UNQU-405):
 *   `ticket.serving` — ticket entered SERVING (serve start)
 *   `ticket.done`    — ticket reached DONE (completion)
 *
 * Rules:
 *  - Only DONE tickets have a processing time; every other status → null.
 *  - Multiple serves (SERVING→WAITING→…→SERVING) → the LAST serve before
 *    completion is used (recalled/re-served time doesn't count).
 *  - First `ticket.done` wins; a later stray done log is ignored.
 *  - Missing serve or done log, or done before serve → null + dataQuality
 *    flag ('incomplete' | 'anomaly') — never a fabricated value.
 *  - Waiting time (issue→call) and step dwell are DIFFERENT metrics —
 *    UNQU-802/804 own them; do not conflate.
 */

export type ProcessingTimeQuality = 'ok' | 'incomplete' | 'anomaly';

export interface ProcessingTimeResult {
  ticketId: string;
  status: string;
  /** serve-start → completion in ms; null unless confidently computable. */
  processingTimeMs: number | null;
  serveStartedAt: string | null;
  completedAt: string | null;
  dataQuality: ProcessingTimeQuality;
}

interface LogRef {
  action: string;
  occurredAt: Date;
}

/** Pure derivation — unit-testable without Mongo. */
export function processingTimeFromLogs(
  logs: LogRef[],
  ticket: { _id: Types.ObjectId; status: string },
): Omit<ProcessingTimeResult, 'ticketId'> {
  const base = {
    status: ticket.status,
    processingTimeMs: null as number | null,
    serveStartedAt: null as string | null,
    completedAt: null as string | null,
    dataQuality: 'incomplete' as ProcessingTimeQuality,
  };
  if (ticket.status !== 'DONE') return base;

  const sorted = [...logs].sort(
    (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime(),
  );
  const doneIdx = sorted.findIndex((l) => l.action === 'ticket.done');
  if (doneIdx === -1) return base;
  const done = sorted[doneIdx];

  // Last serve strictly before completion.
  let serve: LogRef | undefined;
  for (let i = doneIdx - 1; i >= 0; i--) {
    if (sorted[i].action === 'ticket.serving') {
      serve = sorted[i];
      break;
    }
  }
  if (!serve) return { ...base, completedAt: done.occurredAt.toISOString() };

  const ms = done.occurredAt.getTime() - serve.occurredAt.getTime();
  if (ms < 0) {
    // Clock/ordering anomaly — report, don't fabricate.
    return {
      ...base,
      serveStartedAt: serve.occurredAt.toISOString(),
      completedAt: done.occurredAt.toISOString(),
      dataQuality: 'anomaly',
    };
  }
  return {
    status: ticket.status,
    processingTimeMs: ms,
    serveStartedAt: serve.occurredAt.toISOString(),
    completedAt: done.occurredAt.toISOString(),
    dataQuality: 'ok',
  };
}

/**
 * Tenant-scoped single-ticket processing time. Cross-tenant ticketId → 404
 * (uniform, no existence leak). Uses the (ticketId, occurredAt) index.
 */
export async function getTicketProcessingTime(
  tenant: TenantContext,
  ticketId: string,
): Promise<ProcessingTimeResult> {
  if (!Types.ObjectId.isValid(ticketId)) {
    throw new HttpError(404, 'TICKET_NOT_FOUND', 'Ticket not found');
  }
  const ticket = await Ticket.findOne({
    _id: new Types.ObjectId(ticketId),
    ...tenantOrgFilter(tenant),
  })
    .select('status')
    .lean();
  if (!ticket) {
    throw new HttpError(404, 'TICKET_NOT_FOUND', 'Ticket not found');
  }
  const logs = await ProcessLog.find({ ticketId: ticket._id })
    .select('action occurredAt')
    .sort({ occurredAt: 1 })
    .lean();
  return {
    ticketId: String(ticket._id),
    ...processingTimeFromLogs(logs, ticket),
  };
}

// ---------------------------------------------------------------------------
// UNQU-802 / REQ-AN-002 — average waiting time per event/step.
//
// Definition: a wait episode at step S starts when a ticket enters WAITING at
// S (`toStatus: 'WAITING'` log — covers `ticket.issue`, `ticket.waiting`
// recall/advance) and ends when it is CALLED at S (`ticket.called`, same
// stepKey). Duration = called.occurredAt − entry.occurredAt.
//
// Exclusions (documented — contract silent, conservative choice):
//  - Tickets never called (still WAITING / CANCELLED / SKIPPED while waiting)
//    produce no observation.
//  - Anomalous negative durations (clock skew) are skipped + counted.
//  - Re-serve/re-call cycles produce one observation per completed wait.
//
// Scope: per event, grouped by stepKey. Read-only; ProcessLog untouched.
// ---------------------------------------------------------------------------

export interface WaitLogRef {
  ticketId?: Types.ObjectId | null;
  stepKey?: string | null;
  workflowVersionId?: Types.ObjectId | null;
  action: string;
  toStatus?: string | null;
  occurredAt: Date;
}

export interface StepWaitStat {
  stepKey: string;
  sampleCount: number;
  avgWaitSeconds: number;
  minWaitSeconds: number;
  maxWaitSeconds: number;
}

export interface AverageWaitResult {
  eventId: string;
  steps: StepWaitStat[];
  totalSamples: number;
  excludedAnomalies: number;
}

/** Pure derivation — unit-testable without Mongo. */
export function waitDurationsFromLogs(logs: WaitLogRef[]): {
  durations: { stepKey: string; workflowVersionId?: string; seconds: number }[];
  excludedAnomalies: number;
} {
  const sorted = [...logs].sort(
    (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime(),
  );
  // key = ticketId:stepKey → entry time of current wait episode
  const open = new Map<string, number>();
  const durations: { stepKey: string; workflowVersionId?: string; seconds: number }[] = [];
  let excludedAnomalies = 0;

  for (const log of sorted) {
    if (!log.ticketId) continue; // logs without ticket can't form episodes
    const stepKey = log.stepKey ?? '';
    const key = `${String(log.ticketId)}:${stepKey}`;
    if (log.toStatus === 'WAITING') {
      open.set(key, log.occurredAt.getTime());
    } else if (log.action === 'ticket.called' && open.has(key)) {
      const start = open.get(key)!;
      const seconds = (log.occurredAt.getTime() - start) / 1000;
      if (seconds < 0) excludedAnomalies += 1;
      else durations.push({
        stepKey,
        ...(log.workflowVersionId ? { workflowVersionId: String(log.workflowVersionId) } : {}),
        seconds,
      });
      open.delete(key);
    }
  }
  return { durations, excludedAnomalies };
}

/**
 * Shared event-history log shape — superset of every section's projection.
 * UNQU-909: one scan feeds all report sections instead of four.
 */
export interface EventLogRef {
  ticketId?: Types.ObjectId | null;
  stepKey?: string | null;
  workflowVersionId?: Types.ObjectId | null;
  action: string;
  toStatus?: string | null;
  occurredAt: Date;
  counterId?: Types.ObjectId | null;
}

const EVENT_LOG_PROJECTION = {
  ticketId: 1, stepKey: 1, workflowVersionId: 1, action: 1, toStatus: 1, occurredAt: 1, counterId: 1,
} as const;

/**
 * Tenant check + single ProcessLog history scan for an event.
 * Throws uniform 404 for bad id / foreign event — same contract as the
 * individual analytics endpoints.
 */
async function loadEventLogs(
  tenant: TenantContext,
  eventId: string,
): Promise<{ event: { _id: Types.ObjectId }; logs: EventLogRef[] }> {
  if (!Types.ObjectId.isValid(eventId)) {
    throw new HttpError(404, 'EVENT_NOT_FOUND', 'Event not found');
  }
  const event = await Event.findOne({
    _id: new Types.ObjectId(eventId),
    ...tenantOrgFilter(tenant),
  })
    .select('_id')
    .lean();
  if (!event) {
    throw new HttpError(404, 'EVENT_NOT_FOUND', 'Event not found');
  }
  const logs = (await ProcessLog.find(
    { organizationId: tenant.organizationId, eventId: event._id },
    EVENT_LOG_PROJECTION,
  )
    .sort({ occurredAt: 1, _id: 1 })
    .lean()) as unknown as EventLogRef[];
  return { event, logs };
}

/**
 * Tenant-scoped average wait per step for one event. Event must belong to
 * the tenant (uniform 404 otherwise). Logs bounded by the event's history —
 * documented scale limit (UNQU-806/reporting owns windowing).
 */
export async function getAverageWaitByStep(
  tenant: TenantContext,
  eventId: string,
): Promise<AverageWaitResult> {
  const { event, logs } = await loadEventLogs(tenant, eventId);
  return averageWaitFromLogs(logs, String(event._id));
}

function averageWaitFromLogs(logs: EventLogRef[], eventId: string): AverageWaitResult {
  const { durations, excludedAnomalies } = waitDurationsFromLogs(logs);
  const byStep = new Map<string, number[]>();
  for (const d of durations) {
    const arr = byStep.get(d.stepKey) ?? [];
    arr.push(d.seconds);
    byStep.set(d.stepKey, arr);
  }
  const steps: StepWaitStat[] = [...byStep.entries()]
    .map(([stepKey, vals]) => ({
      stepKey,
      sampleCount: vals.length,
      avgWaitSeconds: vals.reduce((a, b) => a + b, 0) / vals.length,
      minWaitSeconds: Math.min(...vals),
      maxWaitSeconds: Math.max(...vals),
    }))
    .sort((a, b) => a.stepKey.localeCompare(b.stepKey));

  return {
    eventId,
    steps,
    totalSamples: durations.length,
    excludedAnomalies,
  };
}

// ---------------------------------------------------------------------------
// UNQU-803 — per-counter performance analytics.
//
// Attribution (UNQU-507 last-claim rule): a service episode belongs to the
// counterId on the ticket's LATEST `ticket.called` ProcessLog before DONE.
// Configuration eligibility (stepKeys/counterIds) is NOT attribution.
//
// Metrics per counter:
//   calls         — count of `ticket.called` logs (each claim episode,
//                   including re-calls after recall)
//   completions   — `ticket.done` attributed to the last-claim counter
//   avgProcessingSeconds — serve→done (UNQU-801 definition) attributed the
//                   same way; sampleCount = attributed completions
//
// Exclusions: done without prior serving log → no processing sample;
// negative durations → excludedAnomalies.
// ---------------------------------------------------------------------------

export interface CounterLogRef extends WaitLogRef {
  counterId?: Types.ObjectId | null;
}

export interface CounterEpisode {
  counterId: string;
  seconds: number;
}

/** Pure derivation — unit-testable without Mongo. */
export function counterDurationsFromLogs(logs: CounterLogRef[]): {
  episodes: CounterEpisode[];
  excludedAnomalies: number;
} {
  const sorted = [...logs].sort(
    (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime(),
  );
  // per ticket: last claim counter + last serve start
  const claims = new Map<string, { counterId: Types.ObjectId; at: number }>();
  const serves = new Map<string, number>();
  const episodes: CounterEpisode[] = [];
  let excludedAnomalies = 0;

  for (const log of sorted) {
    if (!log.ticketId) continue;
    const tid = String(log.ticketId);
    if (log.action === 'ticket.called' && log.counterId) {
      claims.set(tid, { counterId: log.counterId, at: log.occurredAt.getTime() });
    } else if (log.action === 'ticket.serving') {
      serves.set(tid, log.occurredAt.getTime());
    } else if (log.action === 'ticket.done') {
      const serveAt = serves.get(tid);
      const claim = claims.get(tid);
      if (serveAt === undefined || !claim) continue; // incomplete episode
      const seconds = (log.occurredAt.getTime() - serveAt) / 1000;
      if (seconds < 0) {
        excludedAnomalies += 1;
      } else {
        episodes.push({ counterId: String(claim.counterId), seconds });
      }
      serves.delete(tid);
      claims.delete(tid);
    }
  }
  return { episodes, excludedAnomalies };
}

export interface CounterStat {
  counterId: string;
  calls: number;
  completions: number;
  sampleCount: number;
  avgProcessingSeconds: number | null;
  totalProcessingSeconds: number;
}

export interface CounterAnalyticsResult {
  eventId: string;
  counters: CounterStat[];
  totalCalls: number;
  totalCompletions: number;
  excludedAnomalies: number;
}

/**
 * Tenant-scoped per-counter analytics for one event. Event must belong to
 * the tenant (uniform 404). Read-only; full event history scanned once —
 * same documented bound as UNQU-802.
 */
export async function getCounterAnalytics(
  tenant: TenantContext,
  eventId: string,
): Promise<CounterAnalyticsResult> {
  const { event, logs } = await loadEventLogs(tenant, eventId);
  return counterAnalyticsFromLogs(logs, String(event._id));
}

function counterAnalyticsFromLogs(logs: EventLogRef[], eventId: string): CounterAnalyticsResult {
  // Throughput: every claim episode counts (incl. re-calls after recall).
  const callsByCounter = new Map<string, number>();
  for (const l of logs) {
    if (l.action === 'ticket.called' && l.counterId) {
      const k = String(l.counterId);
      callsByCounter.set(k, (callsByCounter.get(k) ?? 0) + 1);
    }
  }

  const { episodes, excludedAnomalies } = counterDurationsFromLogs(logs);
  const byCounter = new Map<string, { completions: number; secs: number[] }>();
  for (const ep of episodes) {
    const e = byCounter.get(ep.counterId) ?? { completions: 0, secs: [] };
    e.completions += 1;
    e.secs.push(ep.seconds);
    byCounter.set(ep.counterId, e);
  }

  const ids = new Set([...callsByCounter.keys(), ...byCounter.keys()]);
  const counters: CounterStat[] = [...ids]
    .map((counterId) => {
      const e = byCounter.get(counterId);
      const secs = e?.secs ?? [];
      return {
        counterId,
        calls: callsByCounter.get(counterId) ?? 0,
        completions: e?.completions ?? 0,
        sampleCount: secs.length,
        avgProcessingSeconds: secs.length
          ? secs.reduce((a, b) => a + b, 0) / secs.length
          : null,
        totalProcessingSeconds: secs.reduce((a, b) => a + b, 0),
      };
    })
    .sort((a, b) => a.counterId.localeCompare(b.counterId));

  return {
    eventId,
    counters,
    totalCalls: [...callsByCounter.values()].reduce((a, b) => a + b, 0),
    totalCompletions: episodes.length,
    excludedAnomalies,
  };
}

// ---------------------------------------------------------------------------
// UNQU-804 — per-step bottleneck analytics.
//
// Grouping: (workflowVersionId, stepKey) — a stable stepKey can exist in
// multiple WorkflowVersions with different definitions; observations are
// NEVER merged across versions (ProcessLog.workflowVersionId = the ticket's
// pinned version, written atomically at transition time).
//
// Metrics per group:
//   waitSamples/avg/min/max — UNQU-802 wait episodes (WAITING-entry →
//     ticket.called at same step), attributed to the pinned version.
//   calls — `ticket.called` count at that step (demand served, incl.
//     re-calls after recall).
//   visits — distinct wait episodes observed (same as waitSamples).
//
// Exclusions identical to UNQU-802 (never-called, cancelled-while-waiting,
// negative anomalies counted in excludedAnomalies).
// ---------------------------------------------------------------------------

export interface StepGroupStat {
  workflowVersionId: string | null;
  stepKey: string;
  calls: number;
  waitSamples: number;
  avgWaitSeconds: number | null;
  minWaitSeconds: number | null;
  maxWaitSeconds: number | null;
}

export interface StepAnalyticsResult {
  eventId: string;
  steps: StepGroupStat[];
  totalWaitSamples: number;
  excludedAnomalies: number;
}

/**
 * Tenant-scoped per-step analytics for one event. Event must belong to the
 * tenant (uniform 404). Read-only; single event-history scan.
 */
export async function getStepAnalytics(
  tenant: TenantContext,
  eventId: string,
): Promise<StepAnalyticsResult> {
  const { event, logs } = await loadEventLogs(tenant, eventId);
  return stepAnalyticsFromLogs(logs, String(event._id));
}

function stepAnalyticsFromLogs(logs: EventLogRef[], eventId: string): StepAnalyticsResult {
  const { durations, excludedAnomalies } = waitDurationsFromLogs(logs);

  // calls per (version,step): ticket.called carries stepKey+version
  const callsByGroup = new Map<string, number>();
  for (const l of logs) {
    if (l.action === 'ticket.called' && l.stepKey) {
      const gk = `${l.workflowVersionId ?? ''}:${l.stepKey}`;
      callsByGroup.set(gk, (callsByGroup.get(gk) ?? 0) + 1);
    }
  }

  const waitsByGroup = new Map<string, number[]>();
  for (const d of durations) {
    const gk = `${d.workflowVersionId ?? ''}:${d.stepKey}`;
    const arr = waitsByGroup.get(gk) ?? [];
    arr.push(d.seconds);
    waitsByGroup.set(gk, arr);
  }

  const groupKeys = new Set([...callsByGroup.keys(), ...waitsByGroup.keys()]);
  const steps: StepGroupStat[] = [...groupKeys]
    .map((gk) => {
      const sep = gk.indexOf(':');
      const versionId = gk.slice(0, sep);
      const stepKey = gk.slice(sep + 1);
      const waits = waitsByGroup.get(gk) ?? [];
      return {
        workflowVersionId: versionId || null,
        stepKey,
        calls: callsByGroup.get(gk) ?? 0,
        waitSamples: waits.length,
        avgWaitSeconds: waits.length
          ? waits.reduce((a, b) => a + b, 0) / waits.length
          : null,
        minWaitSeconds: waits.length ? Math.min(...waits) : null,
        maxWaitSeconds: waits.length ? Math.max(...waits) : null,
      };
    })
    .sort((a, b) =>
      `${a.workflowVersionId ?? ''}:${a.stepKey}`.localeCompare(
        `${b.workflowVersionId ?? ''}:${b.stepKey}`,
      ),
    );

  return {
    eventId,
    steps,
    totalWaitSamples: durations.length,
    excludedAnomalies,
  };
}

// ---------------------------------------------------------------------------
// UNQU-806 / REQ-AN-006 — exportable per-event report.
//
// Composes the established metrics into one tenant-scoped report. Reuses
// UNQU-802/803/804 aggregations + UNQU-805 live statistics verbatim — no
// metric is recomputed or redefined here.
//
// Sections:
//   live     — current-state counts (UNQU-805; NOT historical)
//   waiting  — avg wait per step (UNQU-802)
//   counters — per-counter throughput/processing (UNQU-803)
//   steps    — per-(version,step) bottleneck stats (UNQU-804)
//
// Cost: each section performs its own org+event-scoped scan (documented —
// shares no intermediate state; windowing is a future concern). Report is
// generated on demand; "exportable" = stable JSON document.
// ---------------------------------------------------------------------------

export async function getEventReport(
  tenant: TenantContext,
  eventId: string,
) {
  if (!Types.ObjectId.isValid(eventId)) {
    throw new HttpError(404, 'EVENT_NOT_FOUND', 'Event not found');
  }
  const event = await Event.findOne({
    _id: new Types.ObjectId(eventId),
    ...tenantOrgFilter(tenant),
  })
    .select('name tokenPrefix status')
    .lean();
  if (!event) {
    throw new HttpError(404, 'EVENT_NOT_FOUND', 'Event not found');
  }
  // UNQU-909: ONE ProcessLog history scan feeds all three log-derived
  // sections (was: three parallel full scans of the same range).
  const { logs } = await loadEventLogs(tenant, eventId);
  const [live, waiting, counters, steps] = [
    await getQueueStatistics(tenant, eventId),
    averageWaitFromLogs(logs, eventId),
    counterAnalyticsFromLogs(logs, eventId),
    stepAnalyticsFromLogs(logs, eventId),
  ];
  return {
    event: {
      id: String(event._id),
      name: event.name,
      tokenPrefix: event.tokenPrefix,
      status: event.status,
    },
    generatedAt: new Date().toISOString(),
    live,
    waiting,
    counters,
    steps,
  };
}
