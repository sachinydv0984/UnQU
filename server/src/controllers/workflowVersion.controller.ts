import type { Request, Response } from 'express';
import { sendSuccess } from '../lib/apiResponse.js';
import type { TenantContext } from '../middleware/tenantContext.js';
import {
  addStep,
  publishVersion,
  removeStep,
  reorderSteps,
  updateStep,
} from '../services/workflowVersion.service.js';
import type {
  AddStepInput,
  ReorderStepsInput,
  UpdateStepInput,
} from '../schemas/workflowVersion.schema.js';
import type { WorkflowVersionDocument } from '../models/workflowVersion.model.js';

export function versionView(v: WorkflowVersionDocument) {
  const doc = v as WorkflowVersionDocument & { createdAt?: Date; updatedAt?: Date };
  return {
    id: String(v._id),
    organizationId: String(v.organizationId),
    workflowId: String(v.workflowId),
    versionNumber: v.versionNumber,
    status: v.status,
    publishedAt: v.publishedAt ?? null,
    publishedBy: v.publishedBy ? String(v.publishedBy) : null,
    steps: v.steps.map((s) => ({
      key: s.key,
      name: s.name,
      position: s.position,
      estimatedDurationSec: s.estimatedDurationSec,
      enabled: s.enabled,
      counterIds: s.counterIds.map(String),
    })),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/** POST /workflowversions/:versionId/steps — workflow:manage, DRAFT only. */
export async function addStepToVersion(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const input = req.body as AddStepInput;
  const version = await addStep(tenant, req.params.versionId, input);
  sendSuccess(res, { version: versionView(version) }, 201);
}

/** PATCH /workflowversions/:versionId/steps/:stepKey — workflow:manage, DRAFT only. */
export async function updateStepByKey(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const input = req.body as UpdateStepInput;
  const version = await updateStep(tenant, req.params.versionId, req.params.stepKey, input);
  sendSuccess(res, { version: versionView(version) });
}

/** DELETE /workflowversions/:versionId/steps/:stepKey — workflow:manage, DRAFT only. */
export async function removeStepByKey(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const version = await removeStep(tenant, req.params.versionId, req.params.stepKey);
  sendSuccess(res, { version: versionView(version) });
}

/** PUT /workflowversions/:versionId/steps/order — workflow:manage, DRAFT only. */
export async function reorderStepsByVersion(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const { orderedKeys } = req.body as ReorderStepsInput;
  const version = await reorderSteps(tenant, req.params.versionId, orderedKeys);
  sendSuccess(res, { version: versionView(version) });
}

/** POST /workflowversions/:versionId/publish — BR-WF-02 validation + PUBLISHED + activeVersionId. */
export async function publishWorkflowVersion(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const version = await publishVersion(tenant, req.params.versionId, req.user!.id);
  sendSuccess(res, { version: versionView(version) });
}
