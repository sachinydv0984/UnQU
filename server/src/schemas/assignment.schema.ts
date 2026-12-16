import { z } from 'zod';

const objectIdSchema = z
  .string()
  .regex(/^[a-fA-F0-9]{24}$/, 'Invalid identifier');

export const assignOperatorSchema = z
  .object({ userId: objectIdSchema })
  .strict();
export type AssignOperatorInput = z.infer<typeof assignOperatorSchema>;

export const counterAssignmentParamsSchema = z
  .object({ counterId: objectIdSchema, userId: objectIdSchema })
  .strict();

export const myCountersParamsSchema = z.object({ orgId: objectIdSchema }).strict();
