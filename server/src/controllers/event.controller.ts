import type { Request, Response } from 'express';
import { sendSuccess } from '../lib/apiResponse.js';
import type { TenantContext } from '../middleware/tenantContext.js';
import {
  activateEvent,
  archiveEvent,
  createEvent,
  getEvent,
  listEvents,
  updateEvent,
} from '../services/event.service.js';
import type { CreateEventInput, ListEventsQuery, UpdateEventInput } from '../schemas/event.schema.js';
import type { EventDocument } from '../models/event.model.js';

function eventView(e: EventDocument) {
  const doc = e as EventDocument & { createdAt?: Date; updatedAt?: Date };
  return {
    id: String(e._id),
    organizationId: String(e.organizationId),
    name: e.name,
    description: e.description ?? null,
    status: e.status,
    tokenPrefix: e.tokenPrefix,
    activeFrom: e.activeFrom ?? null,
    activeUntil: e.activeUntil ?? null,
    settings: e.settings ?? null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function tenant(req: Request): TenantContext {
  return req.tenant!;
}

/** GET /organizations/:orgId/events — event:read. */
export async function listOrgEvents(req: Request, res: Response): Promise<void> {
  const query = req.query as ListEventsQuery;
  const events = await listEvents(tenant(req), query.status);
  sendSuccess(res, { events: events.map(eventView) });
}

/** POST /organizations/:orgId/events — event:manage. */
export async function createOrgEvent(req: Request, res: Response): Promise<void> {
  const input = req.body as CreateEventInput;
  const event = await createEvent(tenant(req), input);
  sendSuccess(res, { event: eventView(event) }, 201);
}

/** GET /events/:eventId — event:read (parent-resolved tenant). */
export async function getEventById(req: Request, res: Response): Promise<void> {
  const event = await getEvent(tenant(req), req.params.eventId);
  sendSuccess(res, { event: eventView(event) });
}

/** PATCH /events/:eventId — event:manage. */
export async function updateEventById(req: Request, res: Response): Promise<void> {
  const input = req.body as UpdateEventInput;
  const event = await updateEvent(tenant(req), req.params.eventId, input);
  sendSuccess(res, { event: eventView(event) });
}

/** POST /events/:eventId/activate — event:manage (draft→active). */
export async function activateEventById(req: Request, res: Response): Promise<void> {
  const event = await activateEvent(tenant(req), req.params.eventId);
  sendSuccess(res, { event: eventView(event) });
}

/** POST /events/:eventId/archive — event:manage (active→archived). */
export async function archiveEventById(req: Request, res: Response): Promise<void> {
  const event = await archiveEvent(tenant(req), req.params.eventId);
  sendSuccess(res, { event: eventView(event) });
}
