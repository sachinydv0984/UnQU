import type { Request, Response } from 'express';
import { sendSuccess } from '../lib/apiResponse.js';
import { HttpError } from '../middleware/errorHandler.js';
import { config } from '../config/index.js';
import { Event } from '../models/event.model.js';
import { Organization } from '../models/organization.model.js';
import { Ticket } from '../models/ticket.model.js';
import { issueTicket } from '../services/ticket.service.js';
import { WorkflowVersion } from '../models/workflowVersion.model.js';
import { Counter } from '../models/counter.model.js';
import { emitQueueUpdate, emitTicketUpdate } from '../lib/realtime.js';
import type { PublicIssueBody, TicketLookupQuery } from '../schemas/publicTicket.schema.js';
import type { TicketDocument } from '../models/ticket.model.js';

/**
 * Public customer ticket endpoints (UNQU-705 / REQ-CX-004, API_DESIGN
 * "customer-facing public endpoint" recommendation, BR-X-03).
 *
 * NO auth, NO tenant context — scope derives from the Event/Ticket only.
 * Guards: event must exist, be `active` and inside its window (issueTicket
 * re-checks inside the txn); owning Organization must be `active`.
 * Customer credential = `lookupToken` (crypto-random, per-ticket) — the
 * sequential display token is NEVER a credential.
 */

/** Customer-safe DTO — no internal ids, org data, or ProcessLog. */
function publicTicketView(
  t: TicketDocument,
  eventName?: string,
  queue?: { position: number | null; waitingInStep: number; estimatedWaitSeconds: number | null },
) {
  return {
    token: t.token,
    status: t.status,
    currentStepKey: t.currentStepKey,
    issuedAt: t.issuedAt,
    stepEnteredAt: t.stepEnteredAt,
    // UNQU-607: ordering field — same server clock as ticket:sync/
    // ticket:updated stateChangedAt, lets HTTP-resync clients compare.
    stateChangedAt: t.updatedAt ? new Date(t.updatedAt).toISOString() : null,
    servingStartedAt: t.servingStartedAt ?? null,
    completedAt: t.completedAt ?? null,
    ...(queue ? { queue } : {}),
    ...(eventName ? { event: { name: eventName } } : {}),
  };
}

/**
 * UNQU-702 — derived queue position (DS-02: computed, never stored).
 *
 * Semantics (same as UNQU-404 snapshot): 1-based rank among WAITING tickets
 * of the SAME event+step ordered by FIFO `(stepEnteredAt, sequence)`.
 * Step-scoped, event-wide — NOT counter-specific (counter eligibility is a
 * separate two-sided rule; a customer's line position is their step queue).
 * Null unless the ticket itself is WAITING; terminal/in-flight states report
 * `position: null` + `waitingInStep` for context.
 *
 * Two indexed countDocuments on the FIFO compound index — no N+1, no writes.
 * Not snapshot-atomic: concurrent transitions may shift ranks between the
 * two counts (same ordinary-read consistency as getQueueSnapshot).
 */
async function ticketQueueInfo(ticket: {
  _id: unknown;
  organizationId: unknown;
  eventId: unknown;
  workflowVersionId: unknown;
  currentStepKey: string;
  status: string;
  stepEnteredAt: Date;
  sequence: number;
}): Promise<{ position: number | null; waitingInStep: number; estimatedWaitSeconds: number | null }> {
  const scope = {
    organizationId: ticket.organizationId,
    eventId: ticket.eventId,
    currentStepKey: ticket.currentStepKey,
    status: 'WAITING' as const,
  };
  const waitingInStep = await Ticket.countDocuments(scope);
  if (ticket.status !== 'WAITING') {
    return { position: null, waitingInStep, estimatedWaitSeconds: null };
  }
  const ahead = await Ticket.countDocuments({
    ...scope,
    $or: [
      { stepEnteredAt: { $lt: ticket.stepEnteredAt } },
      { stepEnteredAt: ticket.stepEnteredAt, sequence: { $lt: ticket.sequence } },
    ],
  });
  const position = ahead + 1;
  return {
    position,
    waitingInStep,
    estimatedWaitSeconds: await estimateWaitSeconds(ticket, ahead),
  };
}

/**
 * UNQU-704 / QUEUE_ENGINE §8 — ETA until the ticket can begin service.
 *
 * MVP formula (documented interpretation of §8's simplified form):
 *   etaSeconds = ceil(ahead / capacity) × step.estimatedDurationSec
 * where `ahead` = WAITING tickets before this one at the same step
 * (position−1), and `capacity` = active counters eligible for the step
 * under the TWO-SIDED rule (Counter.stepKeys ∋ step AND pinned
 * WorkflowVersion step.counterIds ∋ counter).
 *
 * Inputs: configured `estimatedDurationSec` (UNQU-308) — historical actuals
 * are UNQU-802/804 scope. Step data comes from the ticket's PINNED
 * WorkflowVersion, never the latest.
 *
 * Null when: capacity = 0 (no eligible counter → cannot be served), or the
 * step has no positive configured duration. Never fabricated.
 */
async function estimateWaitSeconds(
  ticket: { organizationId: unknown; eventId: unknown; workflowVersionId: unknown; currentStepKey: string },
  ahead: number,
): Promise<number | null> {
  const version = await WorkflowVersion.findById(ticket.workflowVersionId)
    .select('steps')
    .lean();
  const step = version?.steps.find((s) => s.key === ticket.currentStepKey);
  const durationSec = step?.estimatedDurationSec ?? 0;
  if (!step || durationSec <= 0) return null;

  const capacity = await Counter.countDocuments({
    organizationId: ticket.organizationId,
    eventId: ticket.eventId,
    status: 'active',
    stepKeys: ticket.currentStepKey,
    _id: { $in: step.counterIds },
  });
  if (capacity === 0) return null;
  return Math.ceil(ahead / capacity) * durationSec;
}

/** POST /public/events/:eventId/tickets — anonymous issuance (rate-limited). */
export async function issuePublicTicket(req: Request, res: Response): Promise<void> {
  const eventId = String(req.params.eventId);
  const input = (req.body ?? {}) as PublicIssueBody;

  const event = await Event.findById(eventId).select('organizationId status activeFrom activeUntil name');
  if (!event) {
    throw new HttpError(404, 'EVENT_NOT_FOUND', 'Event not found');
  }
  const org = await Organization.findById(event.organizationId).select('status');
  if (!org || org.status !== 'active') {
    throw new HttpError(404, 'EVENT_NOT_FOUND', 'Event not found');
  }

  const { ticket, lookupToken, replayed } = await issueTicket(
    { organizationId: event.organizationId },
    eventId,
    input,
    { type: 'CUSTOMER' },
  );

  // Post-commit realtime (same contract as staff issuance, UNQU-604/606; suppress on replay).
  if (!replayed) {
    emitQueueUpdate({
      action: 'issued',
      organizationId: event.organizationId,
      eventId,
      ticket: {
        id: String(ticket._id),
        token: ticket.token,
        status: ticket.status,
        currentStepKey: ticket.currentStepKey,
      },
    });
    emitTicketUpdate({
      id: String(ticket._id),
      eventId: String(ticket.eventId),
      organizationId: String(event.organizationId),
      token: ticket.token,
      status: ticket.status,
      currentStepKey: ticket.currentStepKey,
      updatedAt: ticket.updatedAt,
    });
  }

  sendSuccess(
    res,
    {
      ticket: publicTicketView(ticket, event.name),
      ...(lookupToken
        ? {
            lookupToken,
            // QR/tracking payload for UNQU-701/702 frontend — the lookup
            // credential itself; frontend route `/track` is proposed.
            trackingUrl: `${config.CLIENT_URL}/track?token=${lookupToken}`,
          }
        : {}),
    },
    201,
  );
}

/** GET /public/tickets/lookup?token=<lookupToken>[&event=<eventId>] */
export async function lookupTicket(req: Request, res: Response): Promise<void> {
  const { token, event } = req.query as unknown as TicketLookupQuery;
  const ticket = await Ticket.findOne({ lookupToken: token }).lean();
  // Uniform 404 — never reveal whether a ticket/credential exists.
  if (!ticket || (event && String(ticket.eventId) !== event)) {
    throw new HttpError(404, 'TICKET_NOT_FOUND', 'Ticket not found');
  }
  // UNQU-912: suspended orgs lose customer tracking — same 404 as a bad
  // credential (non-enumerating), matching issuePublicTicket's org guard.
  const org = await Organization.findById(ticket.organizationId).select('status').lean();
  if (!org || org.status !== 'active') {
    throw new HttpError(404, 'TICKET_NOT_FOUND', 'Ticket not found');
  }
  const ev = await Event.findById(ticket.eventId).select('name').lean();
  const queue = await ticketQueueInfo(ticket);
  sendSuccess(res, { ticket: publicTicketView(ticket as TicketDocument, ev?.name, queue) });
}
