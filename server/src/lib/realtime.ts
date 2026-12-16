import type { Server } from 'socket.io';
import { Types } from 'mongoose';
import { ProcessLog } from '../models/processLog.model.js';
import { counterAvailability } from '../services/counter.service.js';
import type { TenantContext } from '../middleware/tenantContext.js';

/**
 * Realtime emission (UNQU-604) — best-effort POST-COMMIT delivery.
 *
 * Contract (SYSTEM_ARCHITECTURE §5.2): one event `queue:updated` emitted to
 * `event:<orgId>:<eventId>` (always) and `counter:<orgId>:<counterId>` (when
 * a calling counter is known). Payload is a minimal change notification —
 * clients refetch the authoritative queue snapshot; ordering is not
 * guaranteed, out-of-order/repeat delivery is safe by design.
 *
 * Emission happens ONLY after the business transaction commits (callers emit
 * after `withTransaction` returns). Delivery guarantee: best-effort — no
 * durable outbox; a socket missed during disconnect simply resyncs via the
 * snapshot API on reconnect/subscribe. No exactly-once claim.
 *
 * Single-instance assumption: the default in-memory adapter is used; a
 * multi-instance deployment needs a Redis/socket.io adapter (documented
 * limitation — not required by current deployment).
 */

let io: Server | null = null;

export function setRealtimeIo(server: Server): void {
  io = server;
}

export interface QueueUpdateEvent {
  action:
    | 'issued'
    | 'called'
    | 'served'
    | 'recalled'
    | 'completed'
    | 'skipped'
    | 'cancelled';
  organizationId: Types.ObjectId | string;
  eventId: Types.ObjectId | string;
  counterId?: Types.ObjectId | string | null;
  ticket: {
    id: string;
    token: string;
    status: string;
    currentStepKey: string | null;
  };
}

export function emitQueueUpdate(evt: QueueUpdateEvent): void {
  if (!io) return; // gateway not attached (tests/scripts) — silent no-op
  const payload = {
    action: evt.action,
    eventId: String(evt.eventId),
    ticket: evt.ticket,
    occurredAt: new Date().toISOString(),
  };
  const org = String(evt.organizationId);
  const rooms = [`event:${org}:${evt.eventId}`];
  if (evt.counterId) rooms.push(`counter:${org}:${evt.counterId}`);
  io.to(rooms).emit('queue:updated', payload);
}

/** Minimal ticket shape needed for a queue:updated notification. */
export interface TicketUpdateSource {
  id: string;
  eventId: string;
  organizationId: string;
  token: string;
  status: string;
  currentStepKey: string | null;
  updatedAt?: Date | string | null;
}

/**
 * Post-commit notification for ticket ops (serve/recall/complete). The
 * counter room is resolved from the latest `ticket.called` ProcessLog — the
 * same trusted claim context used by UNQU-507 authz. One extra indexed read
 * per op; emission itself is fire-and-forget.
 */
export async function notifyTicketUpdate(
  ticket: TicketUpdateSource,
  action: QueueUpdateEvent['action'],
  counterId?: string | null,
): Promise<string | null> {
  let cid = counterId ?? null;
  if (!cid) {
    const log = await ProcessLog.findOne({
      ticketId: ticket.id,
      action: 'ticket.called',
      counterId: { $exists: true, $ne: null },
    })
      .sort({ occurredAt: -1, _id: -1 })
      .select('counterId')
      .lean();
    cid = log?.counterId ? String(log.counterId) : null;
  }
  emitQueueUpdate({
    action,
    organizationId: ticket.organizationId,
    eventId: ticket.eventId,
    counterId: cid,
    ticket: {
      id: ticket.id,
      token: ticket.token,
      status: ticket.status,
      currentStepKey: ticket.currentStepKey,
    },
  });
  emitTicketUpdate(ticket);
  return cid;
}

/**
 * UNQU-606 — `ticket:updated` to `ticket:<ticketId>` room.
 *
 * Customer-safe payload: display token, status, current step key — NO
 * internal ids beyond the room-scoped ticketId, no ProcessLog/operator/
 * assignment data. Staff ticket-room subscribers receive the same event.
 * Post-commit, best-effort; replays gated by callers.
 */
export function emitTicketUpdate(ticket: TicketUpdateSource): void {
  if (!io) return;
  io.to(`ticket:${ticket.id}`).emit('ticket:updated', {
    ticketId: ticket.id,
    token: ticket.token,
    status: ticket.status,
    currentStepKey: ticket.currentStepKey,
    // UNQU-607: same ordering field as ticket:sync so clients can compare
    // snapshot vs live events on one clock domain.
    stateChangedAt: ticket.updatedAt ? new Date(ticket.updatedAt).toISOString() : null,
    occurredAt: new Date().toISOString(),
  });
}

/**
 * UNQU-607 — authoritative ticket snapshot emitted to a SINGLE socket right
 * after it joins a ticket room (`ticket:sync`). This is the resync primitive:
 * reconnect → re-auth → subscribe → receive committed state, then live
 * `ticket:updated` events continue. `stateChangedAt` = the ticket's last
 * committed write time — same server clock as `occurredAt` on events, so
 * clients can order snapshot vs events (accept only newer).
 */
export interface TicketSyncPayload {
  ticketId: string;
  token: string;
  status: string;
  currentStepKey: string | null;
  stateChangedAt: string | null;
  emittedAt: string;
}

export function ticketSyncPayload(ticket: {
  id: string;
  token: string;
  status: string;
  currentStepKey: string | null;
  updatedAt?: Date | string | null;
}): TicketSyncPayload {
  return {
    ticketId: ticket.id,
    token: ticket.token,
    status: ticket.status,
    currentStepKey: ticket.currentStepKey,
    stateChangedAt: ticket.updatedAt ? new Date(ticket.updatedAt).toISOString() : null,
    emittedAt: new Date().toISOString(),
  };
}

/** Emit the committed snapshot to one socket (post-join resync). */
export function emitTicketSyncToSocket(
  socket: { emit: (event: string, payload: TicketSyncPayload) => void },
  ticket: Parameters<typeof ticketSyncPayload>[0],
): void {
  socket.emit('ticket:sync', ticketSyncPayload(ticket));
}

/**
 * UNQU-605 / REQ-CO-004 — `counter:updated` broadcast.
 *
 * Emitted to `counter:<orgId>:<counterId>` only (counter-room subscribers:
 * assigned operators + admins per UNQU-603 authz). Payload carries the
 * counter's CURRENT committed state — `status` (admin) and `availability`
 * (derived via counterAvailability, never stored). Best-effort post-commit;
 * replays don't re-emit (controllers gate on `replayed`).
 */
export function emitCounterUpdate(evt: {
  organizationId: Types.ObjectId | string;
  counterId: Types.ObjectId | string;
  counter: { code: string; name: string; status: string; availability: 'idle' | 'busy' };
  reason: string;
}): void {
  if (!io) return;
  io.to(`counter:${evt.organizationId}:${evt.counterId}`).emit('counter:updated', {
    counterId: String(evt.counterId),
    counter: evt.counter,
    reason: evt.reason,
    occurredAt: new Date().toISOString(),
  });
}

/**
 * Resolve the counter's committed state and broadcast `counter:updated`.
 * Call ONLY after the triggering transaction commits.
 */
export async function notifyCounterUpdate(
  tenant: TenantContext,
  counter: { _id: Types.ObjectId; eventId: Types.ObjectId; code: string; name: string; status: string },
  reason: string,
): Promise<void> {
  const availability = await counterAvailability(tenant, counter);
  emitCounterUpdate({
    organizationId: tenant.organizationId,
    counterId: counter._id,
    counter: { code: counter.code, name: counter.name, status: counter.status, availability },
    reason,
  });
}
