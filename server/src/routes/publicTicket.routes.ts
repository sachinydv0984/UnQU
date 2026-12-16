import { Router } from 'express';
import type { RequestHandler } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import { validate } from '../middleware/validate.js';
import {
  publicIssueBodySchema,
  publicIssueParamsSchema,
  ticketLookupQuerySchema,
} from '../schemas/publicTicket.schema.js';
import { issuePublicTicket, lookupTicket } from '../controllers/publicTicket.controller.js';

/**
 * UNQU-705 public customer routes — mounted at /api/v1/public.
 * No auth; rate-limited per IP (publicLimiter injected for testability).
 */
export function createPublicTicketRouter(publicLimiter: RequestHandler): Router {
  const router = Router();
  router.post(
    '/events/:eventId/tickets',
    publicLimiter,
    validate(publicIssueParamsSchema, 'params'),
    validate(publicIssueBodySchema, 'body'),
    asyncHandler(issuePublicTicket),
  );
  router.get(
    '/tickets/lookup',
    publicLimiter,
    validate(ticketLookupQuerySchema, 'query'),
    asyncHandler(lookupTicket),
  );
  return router;
}
