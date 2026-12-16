import { describe, expect, it } from 'vitest';
import { decideTicketState, type TicketState } from './trackingState';

const base: TicketState = {
  token: 'TKT-1',
  status: 'WAITING',
  currentStepKey: 'a',
  stateChangedAt: '2026-01-01T00:00:00.000Z',
};

describe('decideTicketState (UNQU-607 ordering)', () => {
  it('accepts first state', () => {
    expect(decideTicketState(null, base)).toBe('accept');
  });

  it('accepts strictly newer, ignores strictly older', () => {
    const cur = { ...base, stateChangedAt: '2026-01-01T00:00:02.000Z' };
    expect(decideTicketState(cur, { ...base, stateChangedAt: '2026-01-01T00:00:03.000Z' })).toBe('accept');
    expect(decideTicketState(cur, { ...base, stateChangedAt: '2026-01-01T00:00:01.000Z' })).toBe('ignore');
  });

  it('equal timestamp + identical state → ignore (duplicate)', () => {
    expect(decideTicketState(base, { ...base })).toBe('ignore');
  });

  it('equal timestamp + conflicting state → conflict (refetch)', () => {
    expect(decideTicketState(base, { ...base, status: 'CALLED' })).toBe('conflict');
    expect(decideTicketState(base, { ...base, currentStepKey: 'b' })).toBe('conflict');
  });

  it('missing timestamps: newer missing ts does not regress', () => {
    const noTs = { ...base, stateChangedAt: null };
    expect(decideTicketState(base, noTs)).toBe('ignore'); // null = -inf
    expect(decideTicketState(noTs, base)).toBe('accept');
  });
});
