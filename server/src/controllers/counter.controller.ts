import type { Request, Response } from 'express';
import { Types } from 'mongoose';
import { sendSuccess } from '../lib/apiResponse.js';
import type { TenantContext } from '../middleware/tenantContext.js';
import { callNext } from '../services/queue.service.js';
import { emitQueueUpdate, emitTicketUpdate, notifyCounterUpdate } from '../lib/realtime.js';
import {
  assertIdempotencyKey,
  requestFingerprint,
  runIdempotent,
} from '../services/idempotency.service.js';
import { ticketView } from './ticket.controller.js';
import type { CounterDocument } from '../models/counter.model.js';
import {
  counterAvailability,
  createCounter,
  getCounter,
  getCounterCurrentTicket,
  listCounters,
  updateCounter,
  type CounterAvailability,
} from '../services/counter.service.js';
import type { CreateCounterInput, UpdateCounterInput } from '../schemas/counter.schema.js';

export function counterView(c: CounterDocument, availability?: CounterAvailability) {
  return {
    ...(availability !== undefined ? { availability } : {}),
    id: String(c._id),
    organizationId: String(c.organizationId),
    eventId: String(c.eventId),
    name: c.name,
    code: c.code,
    status: c.status,
    stepKeys: c.stepKeys,
    createdAt: (c as CounterDocument & { createdAt?: Date }).createdAt,
    updatedAt: (c as CounterDocument & { updatedAt?: Date }).updatedAt,
  };
}

/** GET /events/:eventId/counters — counter:read. */
export async function listEventCounters(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const counters = await listCounters(tenant, String(req.params.eventId));
  const views = await Promise.all(
    counters.map(async (c) =>
      counterView(c as CounterDocument, await counterAvailability(tenant, c)),
    ),
  );
  sendSuccess(res, { counters: views });
}

/** POST /events/:eventId/counters — counter:manage. */
export async function createEventCounter(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const input = (req.body ?? {}) as CreateCounterInput;
  const counter = await createCounter(tenant, String(req.params.eventId), input);
  sendSuccess(res, { counter: counterView(counter) }, 201);
}

/** GET /counters/:counterId — counter:read. */
export async function getCounterById(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const counter = await getCounter(tenant, String(req.params.counterId));
  sendSuccess(res, { counter: counterView(counter, await counterAvailability(tenant, counter)) });
}

/** PATCH /counters/:counterId — counter:manage; mutable fields only. */
export async function updateCounterById(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const input = (req.body ?? {}) as UpdateCounterInput;
  const before = await getCounter(tenant, String(req.params.counterId));
  const counter = await updateCounter(tenant, String(req.params.counterId), input);
  if (input.status !== undefined && input.status !== before.status) {
    await notifyCounterUpdate(tenant, counter, 'status');
  }
  sendSuccess(res, { counter: counterView(counter) });
}

/** POST /counters/:counterId/call-next — atomic FIFO claim (queue:operate). */
export async function callNextCounter(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const counterId = String(req.params.counterId);
  const key = req.get('Idempotency-Key');
  assertIdempotencyKey(key);

  if (key) {
    const fingerprint = requestFingerprint(counterId, req.body ?? {});
    const result = await runIdempotent(
      tenant,
      'counter.call-next',
      counterId,
      key,
      fingerprint,
      async (session) => {
        const { ticket, counter } = await callNext(tenant, counterId, session);
        return {
          status: 200,
          body: { ticket: ticketView(ticket), counter: counterView(counter) },
        };
      },
    );
    if (!result.replayed) {
      const t = result.body.ticket as ReturnType<typeof ticketView>;
      emitQueueUpdate({
        action: 'called',
        organizationId: tenant.organizationId,
        eventId: t.eventId,
        counterId,
        ticket: { id: t.id, token: t.token, status: t.status, currentStepKey: t.currentStepKey },
      });
      const c = result.body.counter as ReturnType<typeof counterView>;
      emitTicketUpdate({
        id: t.id, eventId: String(t.eventId), organizationId: String(tenant.organizationId),
        token: t.token, status: t.status, currentStepKey: t.currentStepKey,
        updatedAt: t.updatedAt,
      });
      await notifyCounterUpdate(tenant, {
        _id: new Types.ObjectId(counterId),
        eventId: new Types.ObjectId(c.eventId),
        code: c.code, name: c.name, status: c.status,
      }, 'called');
    }
    sendSuccess(res, result.body, result.status);
    return;
  }

  const { ticket, counter } = await callNext(tenant, counterId);
  emitQueueUpdate({
    action: 'called',
    organizationId: tenant.organizationId,
    eventId: String(ticket.eventId),
    counterId,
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
  await notifyCounterUpdate(tenant, counter, 'called');
  sendSuccess(res, { ticket: ticketView(ticket), counter: counterView(counter) });
}

// counterView is also used by call-next — keep the fuller shape consistent.

/** GET /counters/:counterId/current — the ticket this counter currently claims (queue:read). */
export async function getCounterCurrent(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const ticket = await getCounterCurrentTicket(tenant, String(req.params.counterId));
  sendSuccess(res, { ticket: ticket ? ticketView(ticket) : null });
}
