import { render, screen, waitFor, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import TrackPage from './TrackPage';

// --- socket.io-client mock: controllable fake socket ---
const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
const emitted: { event: string; payload: unknown }[] = [];

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => ({
    on: (ev: string, fn: (...a: unknown[]) => void) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)!.add(fn);
    },
    off: (ev: string, fn: (...a: unknown[]) => void) => listeners.get(ev)?.delete(fn),
    emit: (ev: string, payload: unknown, ack?: (r: unknown) => void) => {
      emitted.push({ event: ev, payload });
      ack?.({ ok: true });
    },
    disconnect: vi.fn(),
    connected: true,
  })),
}));

function fire(ev: string, ...args: unknown[]) {
  listeners.get(ev)?.forEach((fn) => fn(...args));
}

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T00:00:01.000Z';
const T2 = '2026-01-01T00:00:02.000Z';

function ticket(over: Record<string, unknown> = {}) {
  return {
    token: 'TKT-7',
    status: 'WAITING',
    currentStepKey: 'a',
    issuedAt: T0,
    stepEnteredAt: T0,
    servingStartedAt: null,
    completedAt: null,
    stateChangedAt: T0,
    event: { name: 'Fair' },
    ...over,
  };
}

function mockLookup(t: ReturnType<typeof ticket> | null, status = 200) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: status === 200,
      status,
      json: async () =>
        status === 200
          ? { success: true, data: { ticket: t } }
          : { success: false, error: { code: 'TICKET_NOT_FOUND', message: 'nope' } },
    })),
  );
}

function renderTrack(token = 'tok-abc') {
  return render(
    <MemoryRouter initialEntries={[`/track?token=${token}`]}>
      <TrackPage />
    </MemoryRouter>,
  );
}

describe('TrackPage (UNQU-701)', () => {
  beforeEach(() => {
    listeners.clear();
    emitted.length = 0;
    vi.unstubAllGlobals();
  });

  it('loads ticket via lookup, subscribes ticket scope, shows status', async () => {
    mockLookup(ticket());
    renderTrack();
    expect(await screen.findByText('TKT-7')).toBeInTheDocument();
    expect(screen.getByText('Waiting')).toBeInTheDocument();
    await act(async () => { fire('connect'); });
    await waitFor(() =>
      expect(emitted.some((e) => e.event === 'subscribe' && (e.payload as { scope: string }).scope === 'ticket')).toBe(true),
    );
    // socket auth used lookupToken, not ticketId
    const { io } = await import('socket.io-client');
    expect(io).toHaveBeenCalledWith('', expect.objectContaining({ auth: { lookupToken: 'tok-abc' } }));
  });

  it('ticket:sync and ticket:updated update displayed state', async () => {
    mockLookup(ticket());
    renderTrack();
    await screen.findByText('TKT-7');
    await act(async () => { fire('connect'); });
    await act(async () => {
      fire('ticket:sync', { ...ticket(), status: 'CALLED', stateChangedAt: T1 });
    });
    expect(screen.getByText('Called — please proceed')).toBeInTheDocument();
    await act(async () => {
      fire('ticket:updated', { ...ticket(), status: 'DONE', stateChangedAt: T2, completedAt: T2 });
    });
    expect(screen.getByText('Completed')).toBeInTheDocument();
    expect(screen.getByText(/now closed/i)).toBeInTheDocument();
  });

  it('accepted ticket:updated triggers authoritative refetch (position freshness, UNQU-703)', async () => {
    mockLookup(ticket());
    renderTrack();
    await screen.findByText('TKT-7');
    await act(async () => { fire('connect'); });
    const fetchMock = vi.mocked(fetch);
    const callsBefore = fetchMock.mock.calls.length;
    await act(async () => {
      fire('ticket:updated', { ...ticket(), status: 'CALLED', stateChangedAt: T1 });
    });
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore));
    // ignored (stale) event does NOT refetch
    const callsNow = fetchMock.mock.calls.length;
    await act(async () => {
      fire('ticket:updated', { ...ticket(), status: 'WAITING', stateChangedAt: T0 });
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock.mock.calls.length).toBe(callsNow);
  });

  it('older event is ignored; equal-timestamp conflict triggers refetch', async () => {
    mockLookup(ticket({ status: 'SERVING', stateChangedAt: T2 }));
    renderTrack();
    await screen.findByText('Being served');
    await act(async () => { fire('connect'); });
    // stale event → ignored
    await act(async () => {
      fire('ticket:updated', { ...ticket(), status: 'WAITING', stateChangedAt: T0 });
    });
    expect(screen.getByText('Being served')).toBeInTheDocument();
    // equal ts + different status → conflict → authoritative refetch
    const fetchMock = vi.mocked(fetch);
    const callsBefore = fetchMock.mock.calls.length;
    await act(async () => {
      fire('ticket:updated', { ...ticket(), status: 'CALLED', stateChangedAt: T2 });
    });
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore));
  });

  it('invalid credential → safe error, no retry button', async () => {
    mockLookup(null, 404);
    renderTrack('bad-token');
    expect(await screen.findByText(/invalid/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
  });

  it('missing token param → invalid credential error', async () => {
    render(
      <MemoryRouter initialEntries={['/track']}>
        <TrackPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/invalid/i)).toBeInTheDocument();
  });
});
