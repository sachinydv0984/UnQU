import { z } from 'zod';

const objectIdSchema = z
  .string()
  .regex(/^[a-fA-F0-9]{24}$/, 'Invalid identifier');

export const orgParamsSchema = z.object({ orgId: objectIdSchema }).strict();

export const updateOrganizationSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    settings: z.record(z.unknown()).optional(),
  })
  .strict()
  .refine((v) => v.name !== undefined || v.settings !== undefined, {
    message: 'At least one field must be provided',
  });

export type UpdateOrganizationInput = z.infer<typeof updateOrganizationSchema>;
