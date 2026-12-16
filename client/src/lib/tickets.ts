import { apiRequest, get } from './api';

/** Customer-facing ticket DTO (UNQU-705 public lookup/issue contract). */
export interface PublicTicket {
  token: string;
  status: 'WAITING' | 'CALLED' | 'SERVING' | 'DONE' | 'CANCELLED' | 'SKIPPED';
  currentStepKey: string | null;
  issuedAt: string;
  stepEnteredAt: string;
  servingStartedAt: string | null;
  completedAt: string | null;
  /** Last committed write time (server clock) — ordering field (UNQU-607). */
  stateChangedAt: string | null;
  /** UNQU-702 derived position: 1-based FIFO rank in current step's WAITING
   *  queue; null unless status is WAITING. waitingInStep = step queue size. */
  queue?: { position: number | null; waitingInStep: number; estimatedWaitSeconds?: number | null };
  event?: { name: string };
}

export interface IssueTicketResult {
  ticket: PublicTicket;
  lookupToken?: string;
  trackingUrl?: string;
}

export function issuePublicTicket(
  eventId: string,
  body: { customerRef?: string; idempotencyKey?: string } = {},
): Promise<IssueTicketResult> {
  return apiRequest<IssueTicketResult>(`/api/v1/public/events/${eventId}/tickets`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function lookupTicket(lookupToken: string): Promise<{ ticket: PublicTicket }> {
  return get<{ ticket: PublicTicket }>(
    `/api/v1/public/tickets/lookup?token=${encodeURIComponent(lookupToken)}`,
  );
}
