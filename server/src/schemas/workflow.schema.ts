import { z } from 'zod';
import { WORKFLOW_STATUSES } from '../models/workflow.model.js';

const objectIdSchema = z
  .string()
  .regex(/^[a-fA-F0-9]{24}$/, 'Invalid identifier');

export const workflowParamsSchema = z.object({ workflowId: objectIdSchema }).strict();

export const createWorkflowSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
  })
  .strict();

export const updateWorkflowSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
  })
  .strict()
  .refine((v) => v.name !== undefined, {
    message: 'At least one field must be provided',
  });

export const listWorkflowsQuerySchema = z
  .object({
    status: z.enum(WORKFLOW_STATUSES).optional(),
  })
  .strict();

/** POST /workflows/:workflowId/versions — optional explicit clone source. */
export const createVersionSchema = z
  .object({
    sourceVersionId: objectIdSchema.optional(),
  })
  .strict();

/**
 * POST /workflows/:workflowId/activate — `{versionId}` selects version-pointer
 * activation/rollback (UNQU-312); omitted body keeps legacy draft→active.
 */
export const activateWorkflowSchema = z
  .object({
    versionId: objectIdSchema.optional(),
  })
  .strict();

export type CreateWorkflowInput = z.infer<typeof createWorkflowSchema>;
export type UpdateWorkflowInput = z.infer<typeof updateWorkflowSchema>;
export type ListWorkflowsQuery = z.infer<typeof listWorkflowsQuerySchema>;
export type CreateVersionInput = z.infer<typeof createVersionSchema>;
export type ActivateWorkflowInput = z.infer<typeof activateWorkflowSchema>;
