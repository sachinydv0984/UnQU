import type { Request, Response } from 'express';
import { sendSuccess } from '../lib/apiResponse.js';
import type { TenantContext } from '../middleware/tenantContext.js';
import {
  activateWorkflow,
  activateWorkflowVersion,
  archiveWorkflow,
  createWorkflow,
  getWorkflow,
  listWorkflows,
  updateWorkflow,
} from '../services/workflow.service.js';
import { createDraftVersion } from '../services/workflowVersion.service.js';
import { versionView } from './workflowVersion.controller.js';
import { tenantOrgFilter } from '../lib/tenantScope.js';
import { WorkflowVersion, type WorkflowVersionDocument } from '../models/workflowVersion.model.js';
import type {
  ActivateWorkflowInput,
  CreateVersionInput,
  CreateWorkflowInput,
  ListWorkflowsQuery,
  UpdateWorkflowInput,
} from '../schemas/workflow.schema.js';
import type { WorkflowDocument } from '../models/workflow.model.js';

function workflowView(w: WorkflowDocument) {
  const doc = w as WorkflowDocument & { createdAt?: Date; updatedAt?: Date };
  return {
    id: String(w._id),
    organizationId: String(w.organizationId),
    eventId: String(w.eventId),
    name: w.name,
    status: w.status,
    activeVersionId: w.activeVersionId ? String(w.activeVersionId) : null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function tenant(req: Request): TenantContext {
  return req.tenant!;
}

/** GET /events/:eventId/workflows — workflow:read (tenant via event). */
export async function listEventWorkflows(req: Request, res: Response): Promise<void> {
  const query = req.query as ListWorkflowsQuery;
  const workflows = await listWorkflows(tenant(req), req.params.eventId, query.status);
  sendSuccess(res, { workflows: workflows.map(workflowView) });
}

/** POST /events/:eventId/workflows — workflow:manage. */
export async function createEventWorkflow(req: Request, res: Response): Promise<void> {
  const input = req.body as CreateWorkflowInput;
  const workflow = await createWorkflow(tenant(req), req.params.eventId, input);
  sendSuccess(res, { workflow: workflowView(workflow) }, 201);
}

/** GET /workflows/:workflowId — workflow:read (parent-resolved tenant).
 *  UNQU-712: response now includes `versions` (full versionViews) — the
 *  documented "Workflow + versions" contract the admin console needs for
 *  version history/lifecycle display. Read-only; versions are immutable
 *  once non-DRAFT, so embedding is safe. */
export async function getWorkflowById(req: Request, res: Response): Promise<void> {
  const tenantCtx = tenant(req);
  const workflow = await getWorkflow(tenantCtx, req.params.workflowId);
  const versions = await WorkflowVersion.find({
    workflowId: workflow._id,
    ...tenantOrgFilter(tenantCtx),
  })
    .sort({ versionNumber: 1 })
    .lean();
  sendSuccess(res, {
    workflow: workflowView(workflow),
    versions: versions.map((v) => versionView(v as unknown as WorkflowVersionDocument)),
  });
}

/** PATCH /workflows/:workflowId — workflow:manage. */
export async function updateWorkflowById(req: Request, res: Response): Promise<void> {
  const input = req.body as UpdateWorkflowInput;
  const workflow = await updateWorkflow(tenant(req), req.params.workflowId, input);
  sendSuccess(res, { workflow: workflowView(workflow) });
}

/**
 * POST /workflows/:workflowId/activate — workflow:manage.
 * `{versionId}` → activate/rollback the active-version pointer to a
 * PUBLISHED version (UNQU-312); no body → legacy draft→active transition.
 */
export async function activateWorkflowById(req: Request, res: Response): Promise<void> {
  const input = (req.body ?? {}) as ActivateWorkflowInput;
  if (input.versionId) {
    const workflow = await activateWorkflowVersion(
      tenant(req),
      req.params.workflowId,
      input.versionId,
      String(req.user!.id),
    );
    sendSuccess(res, { workflow: workflowView(workflow) });
    return;
  }
  const workflow = await activateWorkflow(tenant(req), req.params.workflowId);
  sendSuccess(res, { workflow: workflowView(workflow) });
}

/** POST /workflows/:workflowId/versions — workflow:manage; clone → new DRAFT. */
export async function createWorkflowVersion(req: Request, res: Response): Promise<void> {
  const input = (req.body ?? {}) as CreateVersionInput;
  const version = await createDraftVersion(
    tenant(req),
    req.params.workflowId,
    input.sourceVersionId,
  );
  sendSuccess(res, { version: versionView(version) }, 201);
}

/** POST /workflows/:workflowId/archive — workflow:manage (active→archived). */
export async function archiveWorkflowById(req: Request, res: Response): Promise<void> {
  const workflow = await archiveWorkflow(tenant(req), req.params.workflowId);
  sendSuccess(res, { workflow: workflowView(workflow) });
}
