import { z } from 'zod';

const objectIdSchema = z
  .string()
  .regex(/^[a-fA-F0-9]{24}$/, 'Invalid identifier');

/**
 * Public customer ticket API (UNQU-705) — no membership, no tenant context.
 * Scope is derived entirely server-side from the Event/Ticket.
 */

export const publicIssueParamsSchema = z.object({ eventId: objectIdSchema }).strict();

export const publicIssueBodySchema = z
  .object({
    customerRef: z.string().trim().min(1).max(200).optional(),
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

export const ticketLookupQuerySchema = z
  .object({
    token: z.string().min(16).max(200),
    event: objectIdSchema.optional(),
  })
  .strict();

export type PublicIssueBody = z.infer<typeof publicIssueBodySchema>;
export type TicketLookupQuery = z.infer<typeof ticketLookupQuerySchema>;
