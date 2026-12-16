import { z } from 'zod';
import { EVENT_STATUSES } from '../models/event.model.js';

const objectIdSchema = z
  .string()
  .regex(/^[a-fA-F0-9]{24}$/, 'Invalid identifier');

export const eventParamsSchema = z.object({ eventId: objectIdSchema }).strict();

const tokenPrefixSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9]{2,8}$/, 'tokenPrefix must be 2-8 letters/digits')
  .transform((v) => v.toUpperCase());

const windowRefine = (v: { activeFrom?: Date; activeUntil?: Date }) =>
  !v.activeFrom || !v.activeUntil || v.activeFrom < v.activeUntil;

const eventFields = {
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).optional(),
  tokenPrefix: tokenPrefixSchema.optional(),
  activeFrom: z.coerce.date().optional(),
  activeUntil: z.coerce.date().optional(),
  settings: z.record(z.unknown()).optional(),
};

export const createEventSchema = z
  .object(eventFields)
  .strict()
  .refine(windowRefine, { message: 'activeFrom must be before activeUntil' });

export const updateEventSchema = z
  .object({ ...eventFields, name: eventFields.name.optional() })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'At least one field must be provided',
  })
  .refine(windowRefine, { message: 'activeFrom must be before activeUntil' });

export const listEventsQuerySchema = z
  .object({
    status: z.enum(EVENT_STATUSES).optional(),
  })
  .strict();

export type CreateEventInput = z.infer<typeof createEventSchema>;
export type UpdateEventInput = z.infer<typeof updateEventSchema>;
export type ListEventsQuery = z.infer<typeof listEventsQuerySchema>;
