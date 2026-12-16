import { Router } from 'express';
import { healthRouter } from './health.routes.js';
import { createAuthRouter } from './auth.routes.js';
import { createOrganizationRouter } from './organization.routes.js';
import { createEventRouter } from './event.routes.js';
import { createWorkflowRouter } from './workflow.routes.js';
import { createWorkflowVersionRouter } from './workflowVersion.routes.js';
import { createCounterRouter } from './counter.routes.js';
import { createTicketRouter } from './ticket.routes.js';
import { createPublicTicketRouter } from './publicTicket.routes.js';
import { createAuthRateLimiters, type AuthRateLimitOptions } from '../middleware/rateLimit.js';

export interface ApiRouterOptions {
  rateLimits?: AuthRateLimitOptions;
}

export function createApiRouter(options: ApiRouterOptions = {}): Router {
  const router = Router();
  const rateLimits = createAuthRateLimiters(options.rateLimits);
  router.use('/health', healthRouter);
  router.use('/auth', createAuthRouter(rateLimits));
  router.use('/public', createPublicTicketRouter(rateLimits.publicLimiter));
  router.use('/organizations', createOrganizationRouter());
  router.use('/events', createEventRouter());
  router.use('/workflows', createWorkflowRouter());
  router.use('/workflowversions', createWorkflowVersionRouter());
  router.use('/counters', createCounterRouter());
  router.use('/tickets', createTicketRouter());
  return router;
}
