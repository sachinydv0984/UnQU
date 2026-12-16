import { Router } from 'express';
import type { Types } from 'mongoose';
import { completeTicketById, recallTicketById, serveTicketById } from '../controllers/ticket.controller.js';
import { asyncHandler } from '../lib/asyncHandler.js';
import { requireAuth } from '../middleware/authenticate.js';
import { requirePermission } from '../middleware/authorize.js';
import { createParentTenantContext } from '../middleware/tenantContext.js';
import { validate } from '../middleware/validate.js';
import { Ticket } from '../models/ticket.model.js';
import { ticketParamsSchema } from '../schemas/ticket.schema.js';

// Parent-resource tenant resolution: :ticketId → owning org (denormalized on
// Ticket) → membership. Missing and cross-tenant tickets → identical 404.
const ticketTenant = createParentTenantContext({
  param: 'ticketId',
  resolveOrgId: async (id: Types.ObjectId) => {
    const ticket = await Ticket.findById(id).select('organizationId').lean();
    return ticket?.organizationId ?? null;
  },
  notFoundCode: 'TICKET_NOT_FOUND',
  notFoundMessage: 'Ticket not found',
});

export function createTicketRouter(): Router {
  const router = Router();

  router.post(
    '/:ticketId/recall',
    requireAuth,
    validate(ticketParamsSchema, 'params'),
    ticketTenant,
    requirePermission('queue:operate'),
    asyncHandler(recallTicketById),
  );

  router.post(
    '/:ticketId/serve',
    requireAuth,
    validate(ticketParamsSchema, 'params'),
    ticketTenant,
    requirePermission('queue:operate'),
    asyncHandler(serveTicketById),
  );

  router.post(
    '/:ticketId/complete',
    requireAuth,
    validate(ticketParamsSchema, 'params'),
    ticketTenant,
    requirePermission('queue:operate'),
    asyncHandler(completeTicketById),
  );

  return router;
}
