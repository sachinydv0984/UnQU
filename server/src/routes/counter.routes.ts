import { Router } from 'express';
import type { Types } from 'mongoose';
import {
  callNextCounter,
  getCounterById,
  getCounterCurrent,
  updateCounterById,
} from '../controllers/counter.controller.js';
import {
  assignCounterOperator,
  listCounterAssignmentsCtrl,
  revokeCounterOperator,
} from '../controllers/assignment.controller.js';
import { asyncHandler } from '../lib/asyncHandler.js';
import { requireAuth } from '../middleware/authenticate.js';
import { requirePermission } from '../middleware/authorize.js';
import { createParentTenantContext } from '../middleware/tenantContext.js';
import { validate } from '../middleware/validate.js';
import { Counter } from '../models/counter.model.js';
import {
  counterParamsSchema,
  updateCounterSchema,
} from '../schemas/counter.schema.js';
import {
  assignOperatorSchema,
  counterAssignmentParamsSchema,
} from '../schemas/assignment.schema.js';

// Parent-resource tenant resolution: :counterId → owning org → membership.
// Missing and cross-tenant counters both yield identical 404 — no leak.
const counterTenant = createParentTenantContext({
  param: 'counterId',
  resolveOrgId: async (id: Types.ObjectId) => {
    const counter = await Counter.findById(id).select('organizationId').lean();
    return counter?.organizationId ?? null;
  },
  notFoundCode: 'COUNTER_NOT_FOUND',
  notFoundMessage: 'Counter not found',
});

export function createCounterRouter(): Router {
  const router = Router();

  // Order is load-bearing: authenticate → validate → resolve+verify tenant
  // (via parent resource) → authorize → controller.
  router.get(
    '/:counterId',
    requireAuth,
    validate(counterParamsSchema, 'params'),
    counterTenant,
    requirePermission('counter:read'),
    asyncHandler(getCounterById),
  );

  router.patch(
    '/:counterId',
    requireAuth,
    validate(counterParamsSchema, 'params'),
    validate(updateCounterSchema),
    counterTenant,
    requirePermission('counter:manage'),
    asyncHandler(updateCounterById),
  );

  // --- Operator assignments (UNQU-505): grant/revoke; assignment:manage. ---
  // UNQU-712: admin console needs the assignment list to manage operators.
  router.get(
    '/:counterId/assignments',
    requireAuth,
    validate(counterParamsSchema, 'params'),
    counterTenant,
    requirePermission('assignment:manage'),
    asyncHandler(listCounterAssignmentsCtrl),
  );

  router.post(
    '/:counterId/assignments',
    requireAuth,
    validate(counterParamsSchema, 'params'),
    validate(assignOperatorSchema),
    counterTenant,
    requirePermission('assignment:manage'),
    asyncHandler(assignCounterOperator),
  );

  router.delete(
    '/:counterId/assignments/:userId',
    requireAuth,
    validate(counterAssignmentParamsSchema, 'params'),
    counterTenant,
    requirePermission('assignment:manage'),
    asyncHandler(revokeCounterOperator),
  );

  // UNQU-711: operator workspace needs the counter's in-flight ticket —
  // queue:read (OPERATOR has it). Read-only, same attribution as UNQU-506/507.
  router.get(
    '/:counterId/current',
    requireAuth,
    validate(counterParamsSchema, 'params'),
    counterTenant,
    requirePermission('queue:read'),
    asyncHandler(getCounterCurrent),
  );

  router.post(
    '/:counterId/call-next',
    requireAuth,
    validate(counterParamsSchema, 'params'),
    counterTenant,
    requirePermission('queue:operate'),
    asyncHandler(callNextCounter),
  );

  return router;
}
