import type { Request, Response } from 'express';
import { sendSuccess } from '../lib/apiResponse.js';
import type { TenantContext } from '../middleware/tenantContext.js';
import { issueTicket, listEventTickets } from '../services/ticket.service.js';
import {
  assertIdempotencyKey,
  requestFingerprint,
  runIdempotent,
  type IdempotentResponse,
} from '../services/idempotency.service.js';
import { recallTicket, completeTicket, serveTicket } from '../services/queue.service.js';
import { emitQueueUpdate, emitTicketUpdate, notifyCounterUpdate, notifyTicketUpdate, type QueueUpdateEvent } from '../lib/realtime.js';
import { Counter } from '../models/counter.model.js';
import type { IssueTicketInput, ListEventTicketsQuery } from '../schemas/ticket.schema.js';
import type { TicketDocument } from '../models/ticket.model.js';

export function ticketView(t: TicketDocument) {
  const doc = t as TicketDocument & { createdAt?: Date; updatedAt?: Date };
  return {
    id: String(t._id),
    organizationId: String(t.organizationId),
    eventId: String(t.eventId),
    token: t.token,
    sequence: t.sequence,
    workflowVersionId: String(t.workflowVersionId),
    customerRef: t.customerRef ?? null,
    status: t.status,
    currentStepKey: t.currentStepKey,
    issuedAt: t.issuedAt,
    stepEnteredAt: t.stepEnteredAt,
    servingStartedAt: t.servingStartedAt,
    completedAt: t.completedAt,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/** POST /events/:eventId/tickets — staff issuance (queue:operate). */
export async function issueEventTicket(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const input = (req.body ?? {}) as IssueTicketInput;
  const { ticket, lookupToken, replayed } = await issueTicket(
    tenant, String(req.params.eventId), input, { type: 'USER', id: String(req.user!.id) },
  );
  // UNQU-604: post-commit realtime notification (best-effort; suppress on replay).
  if (!replayed) {
    emitQueueUpdate({
      action: 'issued',
      organizationId: tenant.organizationId,
      eventId: String(req.params.eventId),
      ticket: {
        id: String(ticket._id),
        token: ticket.token,
        status: ticket.status,
        currentStepKey: ticket.currentStepKey,
      },
    });
    emitTicketUpdate({
      id: String(ticket._id), eventId: String(ticket.eventId), organizationId: String(tenant.organizationId),
      token: ticket.token, status: ticket.status, currentStepKey: ticket.currentStepKey,
      updatedAt: ticket.updatedAt,
    });
  }
  sendSuccess(res, { ticket: ticketView(ticket), ...(lookupToken ? { lookupToken } : {}) }, 201);
}

/**
 * Shared idempotent dispatch for ticket ops (UNQU-412): `Idempotency-Key`
 * header → record+effect+response in one txn; absent → normal path.
 */
async function ticketOp(
  req: Request,
  res: Response,
  operation: 'ticket.serve' | 'ticket.recall' | 'ticket.complete',
  run: (tenant: TenantContext, ticketId: string, session?: import('mongoose').ClientSession) => Promise<TicketDocument>,
): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const ticketId = String(req.params.ticketId);
  const key = req.get('Idempotency-Key');
  assertIdempotencyKey(key);

  const action: QueueUpdateEvent['action'] =
    operation === 'ticket.serve' ? 'served' : operation === 'ticket.recall' ? 'recalled' : 'completed';

  if (key) {
    const fingerprint = requestFingerprint(ticketId, req.body ?? {});
    const result = await runIdempotent(
      tenant,
      operation,
      ticketId,
      key,
      fingerprint,
      async (session): Promise<IdempotentResponse> => {
        const ticket = await run(tenant, ticketId, session);
        return { status: 200, body: { ticket: ticketView(ticket) } };
      },
    );
    // Emit only for a real execution — replays return the stored response
    // without re-notifying (the original commit already emitted).
    if (!result.replayed) {
      const t = result.body.ticket as ReturnType<typeof ticketView>;
      const cid = await notifyTicketUpdate(t, action);
      if (action !== 'served' && cid) {
        const c = await Counter.findOne({ _id: cid, organizationId: tenant.organizationId }).lean();
        if (c) await notifyCounterUpdate(tenant, c, action);
      }
    }
    sendSuccess(res, result.body, result.status);
    return;
  }

  const ticket = await run(tenant, ticketId);
  const view = ticketView(ticket);
  const cid = await notifyTicketUpdate(view, action);
  if (action !== 'served' && cid) {
    const c = await Counter.findOne({ _id: cid, organizationId: tenant.organizationId }).lean();
    if (c) await notifyCounterUpdate(tenant, c, action);
  }
  sendSuccess(res, { ticket: view });
}

/** POST /tickets/:ticketId/serve — CALLED→SERVING (queue:operate). */
export async function serveTicketById(req: Request, res: Response): Promise<void> {
  await ticketOp(req, res, 'ticket.serve', serveTicket);
}

/** POST /tickets/:ticketId/recall — CALLED→WAITING (queue:operate). */
export async function recallTicketById(req: Request, res: Response): Promise<void> {
  await ticketOp(req, res, 'ticket.recall', recallTicket);
}

/** POST /tickets/:ticketId/complete — SERVING→next-step WAITING or DONE. */
export async function completeTicketById(req: Request, res: Response): Promise<void> {
  await ticketOp(req, res, 'ticket.complete', completeTicket);
}

/** GET /events/:eventId/tickets — history list (ticket:read; UNQU-413). */
export async function listEventTicketsByEvent(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const query = req.query as unknown as ListEventTicketsQuery;
  const page = await listEventTickets(tenant, String(req.params.eventId), query);
  sendSuccess(res, {
    tickets: page.tickets.map((t) => ticketView(t)),
    nextCursor: page.nextCursor,
  });
}
