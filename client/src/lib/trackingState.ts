/**
 * UNQU-607 client-side state ordering — pure, testable.
 *
 * `stateChangedAt` is the ticket's last committed write time (server clock,
 * ms resolution). Conservative rule:
 *  - strictly newer            → accept
 *  - strictly older            → ignore
 *  - equal + identical state   → ignore (duplicate delivery)
 *  - equal + conflicting state → 'conflict' → caller refetches authoritative
 *    lookup (never blindly overwrite; ties are possible at ms resolution)
 */

export interface TicketState {
  token: string;
  status: string;
  currentStepKey: string | null;
  stateChangedAt: string | null;
}

export type OrderDecision = 'accept' | 'ignore' | 'conflict';

function ts(v: string | null | undefined): number {
  if (!v) return Number.NEGATIVE_INFINITY;
  const t = Date.parse(v);
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
}

function sameState(a: TicketState, b: TicketState): boolean {
  return a.status === b.status && a.currentStepKey === b.currentStepKey && a.token === b.token;
}

export function decideTicketState(
  current: TicketState | null,
  incoming: TicketState,
): OrderDecision {
  if (!current) return 'accept';
  const c = ts(current.stateChangedAt);
  const i = ts(incoming.stateChangedAt);
  if (i > c) return 'accept';
  if (i < c) return 'ignore';
  return sameState(current, incoming) ? 'ignore' : 'conflict';
}
