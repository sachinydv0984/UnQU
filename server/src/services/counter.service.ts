import { Types } from 'mongoose';
import { HttpError } from '../middleware/errorHandler.js';
import { tenantOrgFilter } from '../lib/tenantScope.js';
import type { TenantContext } from '../middleware/tenantContext.js';
import { Counter } from '../models/counter.model.js';
import { Ticket, type TicketDocument } from '../models/ticket.model.js';
import { ProcessLog } from '../models/processLog.model.js';
import type { CreateCounterInput, UpdateCounterInput } from '../schemas/counter.schema.js';

/**
 * Counter CRUD (UNQU-502) — API_DESIGN counter row.
 * Ownership is ALWAYS derived from the verified tenant + parent Event; clients
 * can never supply organizationId/eventId. Lifecycle = status active⇄disabled
 * (no delete endpoint in the contract — references in published versions,
 * tickets, and logs must survive).
 */

function isDuplicateKey(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000;
}

export async function createCounter(
  tenant: TenantContext,
  eventId: string,
  input: CreateCounterInput,
) {
  try {
    return await Counter.create({
      organizationId: tenant.organizationId,
      eventId,
      name: input.name,
      code: input.code,
      stepKeys: input.stepKeys ?? [],
      ...(input.status ? { status: input.status } : {}),
    });
  } catch (err) {
    if (isDuplicateKey(err)) {
      throw new HttpError(409, 'COUNTER_CODE_TAKEN', 'Counter code already exists for this event');
    }
    throw err;
  }
}

export async function listCounters(tenant: TenantContext, eventId: string) {
  return Counter.find({ eventId, ...tenantOrgFilter(tenant) }).sort({ code: 1 }).lean();
}

export async function getCounter(tenant: TenantContext, counterId: string) {
  if (!Types.ObjectId.isValid(counterId)) {
    throw new HttpError(404, 'COUNTER_NOT_FOUND', 'Counter not found');
  }
  const counter = await Counter.findOne({ _id: counterId, ...tenantOrgFilter(tenant) });
  if (!counter) {
    throw new HttpError(404, 'COUNTER_NOT_FOUND', 'Counter not found');
  }
  return counter;
}

/** PATCH: explicit mutable-field mapping — never spread the body. */
export async function updateCounter(
  tenant: TenantContext,
  counterId: string,
  input: UpdateCounterInput,
) {
  if (!Types.ObjectId.isValid(counterId)) {
    throw new HttpError(404, 'COUNTER_NOT_FOUND', 'Counter not found');
  }
  const $set: Record<string, unknown> = {};
  if (input.name !== undefined) $set.name = input.name;
  if (input.code !== undefined) $set.code = input.code;
  if (input.stepKeys !== undefined) $set.stepKeys = input.stepKeys;
  if (input.status !== undefined) $set.status = input.status;

  try {
    const updated = await Counter.findOneAndUpdate(
      { _id: counterId, ...tenantOrgFilter(tenant) },
      { $set },
      { new: true },
    );
    if (!updated) {
      throw new HttpError(404, 'COUNTER_NOT_FOUND', 'Counter not found');
    }
    return updated;
  } catch (err) {
    if (isDuplicateKey(err)) {
      throw new HttpError(409, 'COUNTER_CODE_TAKEN', 'Counter code already exists for this event');
    }
    throw err;
  }
}

export type CounterAvailability = 'idle' | 'busy';

/**
 * UNQU-506 / BR-Q-11 / DS-06 — counter availability is DERIVED, never stored.
 *
 * A counter is `busy` while it has an in-flight ticket it claimed: any
 * CALLED or SERVING ticket in the counter's event whose LATEST
 * `ticket.called` ProcessLog names this counter. WAITING (incl. recalled),
 * DONE and CANCELLED tickets don't count. Independent of `status`
 * (active/disabled) — a disabled counter can still be busy.
 */
export async function counterAvailability(
  tenant: TenantContext,
  counter: { _id: Types.ObjectId; eventId: Types.ObjectId },
): Promise<CounterAvailability> {
  const active = await Ticket.find({
    eventId: counter.eventId,
    ...tenantOrgFilter(tenant),
    status: { $in: ['CALLED', 'SERVING'] },
  }).select('_id').lean();
  if (active.length === 0) return 'idle';
  const counterId = String(counter._id);
  for (const t of active) {
    const log = await ProcessLog.findOne({
      ticketId: t._id,
      action: 'ticket.called',
      counterId: { $exists: true, $ne: null },
    })
      .sort({ occurredAt: -1, _id: -1 })
      .select('counterId')
      .lean();
    if (log?.counterId && String(log.counterId) === counterId) return 'busy';
  }
  return 'idle';
}

/**
 * UNQU-711 — the ticket currently claimed by this counter, or null.
 *
 * Attribution rule (same as UNQU-506/507): a ticket belongs to the counter
 * named on its LATEST `ticket.called` ProcessLog. "Current" = status
 * CALLED or SERVING (WAITING/DONE/CANCELLED don't count — a recalled or
 * completed ticket frees the counter). When several in-flight tickets were
 * last-claimed by this counter (shouldn't happen via call-next, but the
 * data model permits it), the most recently claimed wins.
 *
 * Read-only; same bounded scan class as counterAvailability — iterates the
 * event's in-flight tickets (typically 0–2) with one indexed log lookup each.
 */
export async function getCounterCurrentTicket(
  tenant: TenantContext,
  counterId: string,
): Promise<TicketDocument | null> {
  if (!Types.ObjectId.isValid(counterId)) {
    throw new HttpError(404, 'COUNTER_NOT_FOUND', 'Counter not found');
  }
  const counter = await Counter.findOne({ _id: counterId, ...tenantOrgFilter(tenant) });
  if (!counter) {
    throw new HttpError(404, 'COUNTER_NOT_FOUND', 'Counter not found');
  }
  const inFlight = await Ticket.find({
    eventId: counter.eventId,
    ...tenantOrgFilter(tenant),
    status: { $in: ['CALLED', 'SERVING'] },
  }).lean();
  if (inFlight.length === 0) return null;

  let best: { ticket: (typeof inFlight)[number]; claimedAt: number } | null = null;
  for (const t of inFlight) {
    const log = await ProcessLog.findOne({
      ticketId: t._id,
      action: 'ticket.called',
      counterId: { $exists: true, $ne: null },
    })
      .sort({ occurredAt: -1, _id: -1 })
      .select('counterId occurredAt')
      .lean();
    if (log?.counterId && String(log.counterId) === counterId) {
      const at = log.occurredAt.getTime();
      if (!best || at > best.claimedAt) best = { ticket: t, claimedAt: at };
    }
  }
  return (best?.ticket ?? null) as unknown as TicketDocument | null;
}
