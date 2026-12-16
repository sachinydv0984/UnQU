import { Router } from 'express';
import { Types } from 'mongoose';
import {
  activateEventById,
  archiveEventById,
  getEventById,
  updateEventById,
} from '../controllers/event.controller.js';
import { createEventWorkflow, listEventWorkflows } from '../controllers/workflow.controller.js';
import { issueEventTicket, listEventTicketsByEvent } from '../controllers/ticket.controller.js';
import { createEventCounter, listEventCounters } from '../controllers/counter.controller.js';
import { getEventQueue, getEventReportById } from '../controllers/queue.controller.js';
import { asyncHandler } from '../lib/asyncHandler.js';
import { requireAuth } from '../middleware/authenticate.js';
import { requirePermission } from '../middleware/authorize.js';
import { createParentTenantContext } from '../middleware/tenantContext.js';
import { validate } from '../middleware/validate.js';
import { Event } from '../models/event.model.js';
import {
  createEventSchema,
  eventParamsSchema,
  listEventsQuerySchema,
  updateEventSchema,
} from '../schemas/event.schema.js';
import {
  createWorkflowSchema,
  listWorkflowsQuerySchema,
} from '../schemas/workflow.schema.js';
import {
  createCounterSchema,
  eventCounterParamsSchema,
} from '../schemas/counter.schema.js';
import { issueTicketSchema, listEventTicketsQuerySchema } from '../schemas/ticket.schema.js';

// Parent-resource tenant resolution (UNQU-302): :eventId → owning org →
// membership verification. Missing event and cross-tenant event both yield
// the same 404 EVENT_NOT_FOUND — no existence leak.
const eventTenant = createParentTenantContext({
  param: 'eventId',
  resolveOrgId: async (id: Types.ObjectId) => {
    const event = await Event.findById(id).select('organizationId').lean();
    return event?.organizationId ?? null;
  },
  notFoundCode: 'EVENT_NOT_FOUND',
  notFoundMessage: 'Event not found',
});

export function createEventRouter(): Router {
  const router = Router();

  // Order is load-bearing: authenticate → validate → resolve+verify tenant
  // (via parent resource) → authorize → controller.
  router.get(
    '/:eventId',
    requireAuth,
    validate(eventParamsSchema, 'params'),
    eventTenant,
    requirePermission('event:read'),
    asyncHandler(getEventById),
  );

  router.patch(
    '/:eventId',
    requireAuth,
    validate(eventParamsSchema, 'params'),
    validate(updateEventSchema),
    eventTenant,
    requirePermission('event:manage'),
    asyncHandler(updateEventById),
  );

  router.post(
    '/:eventId/activate',
    requireAuth,
    validate(eventParamsSchema, 'params'),
    eventTenant,
    requirePermission('event:manage'),
    asyncHandler(activateEventById),
  );

  router.post(
    '/:eventId/archive',
    requireAuth,
    validate(eventParamsSchema, 'params'),
    eventTenant,
    requirePermission('event:manage'),
    asyncHandler(archiveEventById),
  );

  // --- Workflows (UNQU-303): collection routes nested under the event.
  // Tenant already resolved+verified via eventTenant above. ---

  router.get(
    '/:eventId/workflows',
    requireAuth,
    validate(eventParamsSchema, 'params'),
    validate(listWorkflowsQuerySchema, 'query'),
    eventTenant,
    requirePermission('workflow:read'),
    asyncHandler(listEventWorkflows),
  );

  router.post(
    '/:eventId/workflows',
    requireAuth,
    validate(eventParamsSchema, 'params'),
    validate(createWorkflowSchema),
    eventTenant,
    requirePermission('workflow:manage'),
    asyncHandler(createEventWorkflow),
  );

  // --- Tickets (UNQU-402/413): staff issuance + history; tenant via eventTenant. ---
  router.get(
    '/:eventId/tickets',
    requireAuth,
    validate(eventParamsSchema, 'params'),
    validate(listEventTicketsQuerySchema, 'query'),
    eventTenant,
    requirePermission('ticket:read'),
    asyncHandler(listEventTicketsByEvent),
  );

  router.post(
    '/:eventId/tickets',
    requireAuth,
    validate(eventParamsSchema, 'params'),
    validate(issueTicketSchema),
    eventTenant,
    requirePermission('queue:operate'),
    asyncHandler(issueEventTicket),
  );

  // --- Counters (UNQU-502): collection routes nested under the event.
  // Tenant already resolved+verified via eventTenant above. ---
  router.get(
    '/:eventId/counters',
    requireAuth,
    validate(eventParamsSchema, 'params'),
    eventTenant,
    requirePermission('counter:read'),
    asyncHandler(listEventCounters),
  );

  router.post(
    '/:eventId/counters',
    requireAuth,
    validate(eventCounterParamsSchema, 'params'),
    validate(createCounterSchema),
    eventTenant,
    requirePermission('counter:manage'),
    asyncHandler(createEventCounter),
  );

  // --- Event report (UNQU-806): analytics:read (ORG_ADMIN). ---
  router.get(
    '/:eventId/report',
    requireAuth,
    validate(eventParamsSchema, 'params'),
    eventTenant,
    requirePermission('analytics:read'),
    asyncHandler(getEventReportById),
  );

  // --- Queue snapshot (UNQU-404): read-only, queue:read. ---
  router.get(
    '/:eventId/queue',
    requireAuth,
    validate(eventParamsSchema, 'params'),
    eventTenant,
    requirePermission('queue:read'),
    asyncHandler(getEventQueue),
  );

  return router;
}
