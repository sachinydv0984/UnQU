import { Router } from 'express';
import { Types } from 'mongoose';
import {
  activateWorkflowById,
  archiveWorkflowById,
  createWorkflowVersion,
  getWorkflowById,
  updateWorkflowById,
} from '../controllers/workflow.controller.js';
import { asyncHandler } from '../lib/asyncHandler.js';
import { requireAuth } from '../middleware/authenticate.js';
import { requirePermission } from '../middleware/authorize.js';
import { createParentTenantContext } from '../middleware/tenantContext.js';
import { validate } from '../middleware/validate.js';
import { Workflow } from '../models/workflow.model.js';
import {
  activateWorkflowSchema,
  createVersionSchema,
  updateWorkflowSchema,
  workflowParamsSchema,
} from '../schemas/workflow.schema.js';

// Parent-resource tenant resolution: :workflowId → owning org → membership.
// Missing workflow and cross-tenant workflow both yield 404 WORKFLOW_NOT_FOUND.
const workflowTenant = createParentTenantContext({
  param: 'workflowId',
  resolveOrgId: async (id: Types.ObjectId) => {
    const workflow = await Workflow.findById(id).select('organizationId').lean();
    return workflow?.organizationId ?? null;
  },
  notFoundCode: 'WORKFLOW_NOT_FOUND',
  notFoundMessage: 'Workflow not found',
});

export function createWorkflowRouter(): Router {
  const router = Router();

  // Order is load-bearing: authenticate → validate → resolve+verify tenant
  // (via parent resource) → authorize → controller.
  router.get(
    '/:workflowId',
    requireAuth,
    validate(workflowParamsSchema, 'params'),
    workflowTenant,
    requirePermission('workflow:read'),
    asyncHandler(getWorkflowById),
  );

  router.patch(
    '/:workflowId',
    requireAuth,
    validate(workflowParamsSchema, 'params'),
    validate(updateWorkflowSchema),
    workflowTenant,
    requirePermission('workflow:manage'),
    asyncHandler(updateWorkflowById),
  );

  router.post(
    '/:workflowId/versions',
    requireAuth,
    validate(workflowParamsSchema, 'params'),
    validate(createVersionSchema),
    workflowTenant,
    requirePermission('workflow:manage'),
    asyncHandler(createWorkflowVersion),
  );

  router.post(
    '/:workflowId/activate',
    requireAuth,
    validate(workflowParamsSchema, 'params'),
    validate(activateWorkflowSchema),
    workflowTenant,
    requirePermission('workflow:manage'),
    asyncHandler(activateWorkflowById),
  );

  router.post(
    '/:workflowId/archive',
    requireAuth,
    validate(workflowParamsSchema, 'params'),
    workflowTenant,
    requirePermission('workflow:manage'),
    asyncHandler(archiveWorkflowById),
  );

  return router;
}
