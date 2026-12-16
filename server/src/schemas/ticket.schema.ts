import { z } from 'zod';
import { TICKET_STATUSES } from '../models/ticket.model.js';

const objectIdSchema = z
  .string()
  .regex(/^[a-fA-F0-9]{24}$/, 'Invalid identifier');

export const eventTicketParamsSchema = z.object({ eventId: objectIdSchema }).strict();

export const ticketParamsSchema = z.object({ ticketId: objectIdSchema }).strict();

/**
 * POST /events/:eventId/tickets — issuance body. Both fields optional in MVP;
 * `idempotencyKey` uniqueness is enforced at UNQU-412 (field stored now per
 * QUEUE_DOMAIN_MODEL §7 so retries can adopt it without migration).
 */
export const issueTicketSchema = z
  .object({
    customerRef: z.string().trim().min(1).max(200).optional(),
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

export type IssueTicketInput = z.infer<typeof issueTicketSchema>;

/** GET /events/:eventId/tickets — history query (UNQU-413). */
export const listEventTicketsQuerySchema = z
  .object({
    status: z.enum(TICKET_STATUSES).optional(),
    cursor: z.string().min(1).max(500).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export type ListEventTicketsQuery = z.infer<typeof listEventTicketsQuerySchema>;
