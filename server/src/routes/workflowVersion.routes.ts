import { Router } from 'express';
import { Types } from 'mongoose';
import {
  addStepToVersion,
  publishWorkflowVersion,
  removeStepByKey,
  reorderStepsByVersion,
  updateStepByKey,
} from '../controllers/workflowVersion.controller.js';
import { asyncHandler } from '../lib/asyncHandler.js';
import { requireAuth } from '../middleware/authenticate.js';
import { requirePermission } from '../middleware/authorize.js';
import { createParentTenantContext } from '../middleware/tenantContext.js';
import { validate } from '../middleware/validate.js';
import { WorkflowVersion } from '../models/workflowVersion.model.js';
import {
  addStepSchema,
  reorderStepsSchema,
  stepParamsSchema,
  updateStepSchema,
  versionParamsSchema,
} from '../schemas/workflowVersion.schema.js';

// Parent-resource tenant resolution: :versionId → owning orgId (denormalized,
// immutable, set from the parent workflow at creation) → membership verify.
// Missing version and cross-tenant version both yield 404 VERSION_NOT_FOUND.
const versionTenant = createParentTenantContext({
  param: 'versionId',
  resolveOrgId: async (id: Types.ObjectId) => {
    const version = await WorkflowVersion.findById(id).select('organizationId').lean();
    return version?.organizationId ?? null;
  },
  notFoundCode: 'VERSION_NOT_FOUND',
  notFoundMessage: 'Workflow version not found',
});

export function createWorkflowVersionRouter(): Router {
  const router = Router();

  router.post(
    '/:versionId/steps',
    requireAuth,
    validate(versionParamsSchema, 'params'),
    validate(addStepSchema),
    versionTenant,
    requirePermission('workflow:manage'),
    asyncHandler(addStepToVersion),
  );

  router.patch(
    '/:versionId/steps/:stepKey',
    requireAuth,
    validate(stepParamsSchema, 'params'),
    validate(updateStepSchema),
    versionTenant,
    requirePermission('workflow:manage'),
    asyncHandler(updateStepByKey),
  );

  router.delete(
    '/:versionId/steps/:stepKey',
    requireAuth,
    validate(stepParamsSchema, 'params'),
    versionTenant,
    requirePermission('workflow:manage'),
    asyncHandler(removeStepByKey),
  );

  // Literal 'order' segment must not collide with :stepKey — different method.
  router.put(
    '/:versionId/steps/order',
    requireAuth,
    validate(versionParamsSchema, 'params'),
    validate(reorderStepsSchema),
    versionTenant,
    requirePermission('workflow:manage'),
    asyncHandler(reorderStepsByVersion),
  );

  router.post(
    '/:versionId/publish',
    requireAuth,
    validate(versionParamsSchema, 'params'),
    versionTenant,
    requirePermission('workflow:manage'),
    asyncHandler(publishWorkflowVersion),
  );

  return router;
}
