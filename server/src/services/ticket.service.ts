import mongoose, { Types } from 'mongoose';
import { randomBytes } from 'node:crypto';
import { HttpError } from '../middleware/errorHandler.js';
import { tenantOrgFilter } from '../lib/tenantScope.js';
import { Event } from '../models/event.model.js';
import { ProcessLog } from '../models/processLog.model.js';
import { Sequence } from '../models/sequence.model.js';
import { Ticket, type TicketDocument } from '../models/ticket.model.js';
import { Workflow } from '../models/workflow.model.js';
import { WorkflowVersion } from '../models/workflowVersion.model.js';
import type { IssueTicketInput } from '../schemas/ticket.schema.js';
import type { TenantContext } from '../middleware/tenantContext.js';
import type { TicketStatus } from '../models/ticket.model.js';

/**
 * Ticket issuance (UNQU-402) — QUEUE_DOMAIN_MODEL §6/§9.
 *
 * One transaction: event eligibility → active workflow → published
 * activeVersion → atomic sequence `$inc` → Ticket insert (immutable pin,
 * first enabled step) → ProcessLog entry. Snapshot isolation makes the
 * pinned version exactly the one active at commit; a concurrent
 * publish/rollback/activation either precedes the snapshot (new version
 * bound) or follows it (old version bound) — both valid serializations.
 * Sequence allocation rolls back with the txn, so no gaps and no partial
 * tickets on failure.
 */

function isDuplicateKey(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: number }).code === 11000
  );
}

export interface IssueActor {
  type: 'USER' | 'CUSTOMER';
  id?: string;
}

export async function issueTicket(
  tenant: { organizationId: mongoose.Types.ObjectId },
  eventId: string,
  input: IssueTicketInput,
  actor: IssueActor,
): Promise<{ ticket: TicketDocument; lookupToken: string | null; replayed: boolean }> {
  const session = await mongoose.startSession();
  try {
    const result = await session.withTransaction(async () => {
      // 1. Event must exist inside the verified tenant AND be issuable
      //    (BR-EVT-03: status=active within active window).
      const event = await Event.findOne({ _id: eventId, ...tenantOrgFilter(tenant) }).session(session);
      if (!event) {
        throw new HttpError(404, 'EVENT_NOT_FOUND', 'Event not found');
      }
      const now = new Date();
      const inWindow =
        (!event.activeFrom || event.activeFrom <= now) &&
        (!event.activeUntil || event.activeUntil >= now);
      if (event.status !== 'active' || !inWindow) {
        throw new HttpError(409, 'EVENT_NOT_ACTIVE', 'Event is not open for ticket issuance');
      }

      // 2. Exactly one ACTIVE workflow per event (A-13 partial unique index).
      const workflow = await Workflow.findOne({
        eventId,
        ...tenantOrgFilter(tenant),
        status: 'active',
      }).session(session);
      if (!workflow) {
        throw new HttpError(409, 'NO_ACTIVE_WORKFLOW', 'Event has no active workflow');
      }
      if (!workflow.activeVersionId) {
        throw new HttpError(409, 'NO_ACTIVE_VERSION', 'Active workflow has no published version');
      }

      // 3. Pinned version must be PUBLISHED and belong to this workflow+org.
      const version = await WorkflowVersion.findOne({
        _id: workflow.activeVersionId,
        workflowId: workflow._id,
        ...tenantOrgFilter(tenant),
        status: 'PUBLISHED',
      }).session(session);
      if (!version) {
        throw new HttpError(409, 'NO_ACTIVE_VERSION', 'Active workflow version is not published');
      }

      // Idempotent replay (UNQU-412): same key + same customerRef → return the
      // originally issued ticket; same key + different payload → conflict.
      if (input.idempotencyKey) {
        const existing = await Ticket.findOne({
          eventId,
          idempotencyKey: input.idempotencyKey,
          ...tenantOrgFilter(tenant),
        }).session(session);
        if (existing) {
          if ((existing.customerRef ?? undefined) !== (input.customerRef ?? undefined)) {
            throw new HttpError(
              409,
              'IDEMPOTENCY_CONFLICT',
              'Idempotency key was already used with a different request',
            );
          }
          return { ticket: existing, lookupToken: existing.lookupToken ?? null, replayed: true };
        }
      }

      // 4. First enabled step in version order (BR-WF-02 guarantees ≥1).
      const firstStep = version.steps
        .filter((s) => s.enabled)
        .sort((a, b) => a.position - b.position)[0];
      if (!firstStep) {
        throw new HttpError(409, 'NO_ENABLED_STEPS', 'Workflow version has no enabled steps');
      }

      // 5. Atomic per-event sequence → token `<PREFIX>-<SEQ>` (BR-Q-01).
      const seq = await Sequence.findOneAndUpdate(
        { _id: `event:${eventId}:token` },
        { $inc: { value: 1 } },
        { upsert: true, new: true, session },
      );
      const sequence = seq!.value;
      const token = `${event.tokenPrefix}-${sequence}`;

      // 6. Ticket + first ProcessLog entry, atomically.
      const [created] = await Ticket.create(
        [
          {
            organizationId: tenant.organizationId,
            eventId,
            token,
            sequence,
            workflowVersionId: version._id,
            customerRef: input.customerRef,
            idempotencyKey: input.idempotencyKey,
            lookupToken: randomBytes(32).toString('base64url'),
            status: 'WAITING',
            currentStepKey: firstStep.key,
            stepEnteredAt: now,
            issuedAt: now,
          },
        ],
        { session },
      );

      await ProcessLog.create(
        [
          {
            organizationId: tenant.organizationId,
            ticketId: created._id,
            eventId,
            workflowId: workflow._id,
            workflowVersionId: version._id,
            stepKey: firstStep.key,
            toStatus: 'WAITING',
            action: 'ticket.issue',
            actorType: actor.type,
            ...(actor.id ? { actorId: new mongoose.Types.ObjectId(actor.id) } : {}),
            occurredAt: now,
            metadata: { token, sequence },
          },
        ],
        { session },
      );

      return { ticket: created, lookupToken: created.lookupToken ?? null, replayed: false };
    });
    return result;
  } catch (err) {
    // Concurrent same-key issuance: unique index rejected the second insert —
    // replay the winner's ticket (or conflict on payload mismatch).
    if (isDuplicateKey(err) && input.idempotencyKey) {
      const existing = await Ticket.findOne({
        eventId,
        idempotencyKey: input.idempotencyKey,
        ...tenantOrgFilter(tenant),
      });
      if (existing) {
        if ((existing.customerRef ?? undefined) !== (input.customerRef ?? undefined)) {
          throw new HttpError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Idempotency key was already used with a different request',
          );
        }
        return { ticket: existing, lookupToken: existing.lookupToken ?? null, replayed: true };
      }
      throw new HttpError(409, 'DUPLICATE_KEY', 'Duplicate key violation');
    }
    if (isDuplicateKey(err)) {
      throw new HttpError(409, 'DUPLICATE_KEY', 'Duplicate key violation');
    }
    throw err;
  } finally {
    await session.endSession();
  }
}

// ---------------------------------------------------------------------------
// UNQU-413 — event queue history (staff, ticket:read).
//
// Cursor-paginated Ticket list scoped to tenant+event. Ordering is
// deterministic: issuedAt DESC, _id DESC (newest first). Cursor is an opaque
// base64 {i: issuedAt ISO, id} of the last returned row — no client-trusted
// offsets, stable under concurrent inserts.
//
// Status filter is exact-match on the stored enum; "completed history" =
// DONE (terminal success) — CANCELLED/SKIPPED are separate explicit filters,
// never silently folded into DONE.
// ---------------------------------------------------------------------------

export interface TicketHistoryQuery {
  status?: TicketStatus;
  cursor?: string;
  limit: number;
}

export interface TicketHistoryPage {
  tickets: TicketDocument[];
  nextCursor: string | null;
}

interface HistoryCursor {
  i: string; // issuedAt ISO
  id: string; // ticket _id
}

function encodeCursor(c: HistoryCursor): string {
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): HistoryCursor {
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as HistoryCursor;
    if (typeof c.i !== 'string' || typeof c.id !== 'string' ||
        !Types.ObjectId.isValid(c.id) || Number.isNaN(Date.parse(c.i))) {
      throw new Error('bad');
    }
    return c;
  } catch {
    throw new HttpError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
  }
}

export async function listEventTickets(
  tenant: TenantContext,
  eventId: string,
  query: TicketHistoryQuery,
): Promise<TicketHistoryPage> {
  if (!Types.ObjectId.isValid(eventId)) {
    throw new HttpError(404, 'EVENT_NOT_FOUND', 'Event not found');
  }
  // Tenant+event ownership: the eventTenant middleware already verified the
  // parent; this filter makes the query itself tenant-safe regardless.
  const filter: Record<string, unknown> = {
    eventId: new Types.ObjectId(eventId),
    ...tenantOrgFilter(tenant),
  };
  if (query.status) filter.status = query.status;
  if (query.cursor) {
    const c = decodeCursor(query.cursor);
    const issuedAt = new Date(c.i);
    filter.$or = [
      { issuedAt: { $lt: issuedAt } },
      { issuedAt, _id: { $lt: new Types.ObjectId(c.id) } },
    ];
  }
  const rows = await Ticket.find(filter)
    .sort({ issuedAt: -1, _id: -1 })
    .limit(query.limit + 1)
    .lean();
  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;
  const last = page[page.length - 1] as unknown as { issuedAt: Date; _id: Types.ObjectId } | undefined;
  return {
    tickets: page as unknown as TicketDocument[],
    nextCursor: hasMore && last
      ? encodeCursor({ i: last.issuedAt.toISOString(), id: String(last._id) })
      : null,
  };
}
