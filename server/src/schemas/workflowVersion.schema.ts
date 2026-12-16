import { z } from 'zod';

const objectIdSchema = z
  .string()
  .regex(/^[a-fA-F0-9]{24}$/, 'Invalid identifier');

export const versionParamsSchema = z.object({ versionId: objectIdSchema }).strict();

// Step key: stable slug, URL-safe (used in /steps/:stepKey routes).
const stepKeySchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/, 'key must be a slug (letters, digits, _ or -, ≤64 chars)');

export const stepParamsSchema = z
  .object({ versionId: objectIdSchema, stepKey: stepKeySchema })
  .strict();

/**
 * POST /workflowversions/:versionId/steps — UNQU-304 add-step contract.
 * `position` is server-derived (max+1); client-supplied position and any
 * protected/mass-assignment fields are rejected by .strict().
 */
export const addStepSchema = z
  .object({
    key: stepKeySchema,
    name: z.string().trim().min(1).max(120),
    estimatedDurationSec: z.number().int().min(0),
    enabled: z.boolean().optional(),
    counterIds: z.array(objectIdSchema).max(50).optional(),
  })
  .strict();

export type AddStepInput = z.infer<typeof addStepSchema>;

/**
 * PATCH /workflowversions/:versionId/steps/:stepKey — UNQU-305 contract.
 * All mutable fields optional; ≥1 required. `key`/`position` and all
 * protected fields rejected by .strict(). Omitted fields are untouched;
 * explicit false/0 are honored (no defaults re-applied).
 */
export const updateStepSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    estimatedDurationSec: z.number().int().min(0).optional(),
    enabled: z.boolean().optional(),
    counterIds: z.array(objectIdSchema).max(50).optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'At least one field must be provided',
  });

export type UpdateStepInput = z.infer<typeof updateStepSchema>;

/**
 * PUT /workflowversions/:versionId/steps/order — UNQU-307 contract.
 * `orderedKeys` must be an exact permutation of the version's current step
 * keys (verified atomically at write time); duplicates rejected here.
 * Empty array is valid only when the version has no steps.
 */
export const reorderStepsSchema = z
  .object({
    orderedKeys: z.array(stepKeySchema),
  })
  .strict()
  .refine((v) => new Set(v.orderedKeys).size === v.orderedKeys.length, {
    message: 'orderedKeys must not contain duplicates',
  });

export type ReorderStepsInput = z.infer<typeof reorderStepsSchema>;
