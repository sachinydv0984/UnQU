import { z } from 'zod';

const objectIdSchema = z
  .string()
  .regex(/^[a-fA-F0-9]{24}$/, 'Invalid identifier');

// Org-facing counter code: short machine-friendly identifier (BR-CO-03 makes
// it unique per event; format kept permissive but bounded).
const codeSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'Invalid counter code');

const stepKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, 'Invalid step key');

const stepKeysSchema = z
  .array(stepKeySchema)
  .max(100)
  .transform((keys) => [...new Set(keys)]);

export const counterParamsSchema = z.object({ counterId: objectIdSchema }).strict();
export const eventCounterParamsSchema = z.object({ eventId: objectIdSchema }).strict();

export const createCounterSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    code: codeSchema,
    stepKeys: stepKeysSchema.optional(),
    status: z.enum(['active', 'disabled']).optional(),
  })
  .strict();
export type CreateCounterInput = z.infer<typeof createCounterSchema>;

// PATCH: only mutable fields; ownership fields rejected by .strict().
export const updateCounterSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    code: codeSchema.optional(),
    stepKeys: stepKeysSchema.optional(),
    status: z.enum(['active', 'disabled']).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'No fields to update' });
export type UpdateCounterInput = z.infer<typeof updateCounterSchema>;
