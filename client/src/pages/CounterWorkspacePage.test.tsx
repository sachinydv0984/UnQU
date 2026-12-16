import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CounterWorkspacePage from './CounterWorkspacePage';

const ORG = 'org-1';
const COUNTER_ID = 'c1';

let authState: Record<string, unknown>;
let socketCb: (() => void) | null;

vi.mock('../auth/AuthContext', () => ({
  useAuth: () => authState,
}));

vi.mock('../hooks/useOperatorSocket', () => ({
  useOperatorSocket: (_c: string | null, _e: string | null, events: { onChange: () => void }) => {
    socketCb = events.onChange;
    return { connected: true };
  },
}));

const counter = (over: Record<string, unknown> = {}) => ({
  id: COUNTER_ID, organizationId: ORG, eventId: 'e1', name: 'Front Desk', code: 'FD1',
  status: 'active', stepKeys: ['a'], availability: 'idle', ...over,
});

const staffTicket = (over: Record<string, unknown> = {}) => ({
  id: 't1', organizationId: ORG, eventId: 'e1', token: 'TKT-1', sequence: 1,
  workflowVersionId: 'v1', customerRef: null, status: 'CALLED', currentStepKey: 'a',
  issuedAt: '2026-01-01T00:00:00Z', stepEnteredAt: '2026-01-01T00:00:00Z',
  servingStartedAt: null, completedAt: null,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  ...over,
});

const queueStep = (over: Record<string, unknown> = {}) => ({
  stepKey: 'a',
  waiting: [
    { id: 'w1', token: 'TKT-2', sequence: 2, position: 1, stepEnteredAt: '2026-01-01T00:00:00Z', issuedAt: '2026-01-01T00:00:00Z', customerRef: null },
  ],
  ...over,
});

/** fetch stub keyed by URL fragment; records POST calls. */
function stubFetch(handlers: Record<string, { status?: number; data?: unknown }>) {
  const calls: { method: string; url: string }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ method: init?.method ?? 'GET', url });
      for (const [frag, h] of Object.entries(handlers)) {
        if (url.includes(frag)) {
          const status = h.status ?? 200;
          return {
            ok: status >= 200 && status < 300,
            status,
            json: async () =>
              status < 300
                ? { success: true, data: h.data }
                : { success: false, error: { code: 'ERR', message: 'fail' } },
          } as Response;
        }
      }
      return { ok: false, status: 404, json: async () => ({ success: false, error: { code: 'X', message: 'nf' } }) } as Response;
    }),
  );
  return calls;
}

function renderWorkspace() {
  return render(
    <MemoryRouter initialEntries={[`/operator/counters/${COUNTER_ID}`]}>
      <Routes>
        <Route path="/operator/counters/:counterId" element={<CounterWorkspacePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

function baseAuth() {
  return {
    phase: 'authenticated',
    user: { id: 'u1', name: 'Op', email: 'op@x.com', status: 'active' },
    memberships: [{ organizationId: ORG, organizationName: 'Org', role: 'OPERATOR', status: 'active' }],
    activeMemberships: [{ organizationId: ORG, organizationName: 'Org', role: 'OPERATOR', status: 'active' }],
    selectedOrgId: ORG,
    sessionExpired: false,
    login: vi.fn(), logout: vi.fn(), refresh: vi.fn(), selectOrg: vi.fn(), acceptInvite: vi.fn(),
  };
}

function happyFetch(extra: Record<string, { status?: number; data?: unknown }> = {}) {
  return stubFetch({
    'my/counters': { data: { counters: [counter()] } },
    '/queue': { data: { queue: [queueStep()] } },
    '/current': { data: { ticket: null } },
    ...extra,
  });
}

describe('CounterWorkspacePage (UNQU-711)', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    socketCb = null;
    authState = baseAuth();
  });

  it('loads counter, queue snapshot and current ticket; shows waiting list', async () => {
    happyFetch({ '/current': { data: { ticket: staffTicket() } } });
    renderWorkspace();
    expect(await screen.findByText('TKT-1')).toBeInTheDocument();
    expect(screen.getByText(/Called/)).toBeInTheDocument();
    expect(screen.getByText('TKT-2')).toBeInTheDocument(); // waiting ticket
    expect(screen.getByRole('button', { name: /call next/i })).toBeInTheDocument();
  });

  it('call-next POSTs to the counter endpoint and refreshes', async () => {
    const calls = happyFetch();
    renderWorkspace();
    await screen.findByText('Front Desk');
    await userEvent.click(screen.getByRole('button', { name: /call next/i }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.url.includes('/call-next'))).toBe(true),
    );
  });

  it('CALLED ticket offers serve + recall; SERVING offers complete', async () => {
    happyFetch({ '/current': { data: { ticket: staffTicket() } } });
    renderWorkspace();
    await screen.findByText('TKT-1');
    expect(screen.getByRole('button', { name: /start serving/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /recall/i })).toBeInTheDocument();

    // switch to SERVING → complete appears
    vi.unstubAllGlobals();
    happyFetch({ '/current': { data: { ticket: staffTicket({ status: 'SERVING' }) } } });
    renderWorkspace();
    expect(await screen.findAllByText('TKT-1')).not.toHaveLength(0);
    expect(screen.getAllByRole('button', { name: /complete/i }).length).toBeGreaterThan(0);
  });

  it('unassigned counter → dedicated state, no ops', async () => {
    stubFetch({ 'my/counters': { data: { counters: [] } } });
    renderWorkspace();
    expect(await screen.findByText(/not assigned to you/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /call next/i })).not.toBeInTheDocument();
  });

  it('missing selectedOrgId resolves to unassigned state instead of infinite loading', async () => {
    authState = { ...baseAuth(), selectedOrgId: null, activeMemberships: [] };
    renderWorkspace();
    expect(await screen.findByText(/not assigned to you/i)).toBeInTheDocument();
  });

  it('socket onChange triggers authoritative reload', async () => {
    const calls = happyFetch();
    renderWorkspace();
    await screen.findByText('Front Desk');
    const before = calls.filter((c) => c.url.includes('/current')).length;
    socketCb?.();
    await waitFor(() =>
      expect(calls.filter((c) => c.url.includes('/current')).length).toBeGreaterThan(before),
    );
  });

  it('QUEUE_EMPTY error is shown as a friendly message', async () => {
    const calls = happyFetch({ 'call-next': { status: 409, data: undefined } });
    // make the error envelope carry the real code
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ method: init?.method ?? 'GET', url });
        if (url.includes('call-next')) {
          return { ok: false, status: 409, json: async () => ({ success: false, error: { code: 'QUEUE_EMPTY', message: 'empty' } }) } as Response;
        }
        if (url.includes('my/counters')) return { ok: true, status: 200, json: async () => ({ success: true, data: { counters: [counter()] } }) } as Response;
        if (url.includes('/queue')) return { ok: true, status: 200, json: async () => ({ success: true, data: { queue: [] } }) } as Response;
        if (url.includes('/current')) return { ok: true, status: 200, json: async () => ({ success: true, data: { ticket: null } }) } as Response;
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }),
    );
    renderWorkspace();
    await screen.findByText('Front Desk');
    await userEvent.click(screen.getByRole('button', { name: /call next/i }));
    expect(await screen.findByText(/no tickets are waiting for this counter/i)).toBeInTheDocument();
  });
});
