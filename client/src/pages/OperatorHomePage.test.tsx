import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import OperatorHomePage from './OperatorHomePage';

let authState: Record<string, unknown>;

vi.mock('../auth/AuthContext', () => ({
  useAuth: () => authState,
}));

const ORG = 'org-1';
const counter = (over: Record<string, unknown> = {}) => ({
  id: 'c1', organizationId: ORG, eventId: 'e1', name: 'Front Desk', code: 'FD1',
  status: 'active', stepKeys: ['a'], availability: 'idle', ...over,
});

function baseAuth(over: Record<string, unknown> = {}) {
  return {
    phase: 'authenticated',
    user: { id: 'u1', name: 'Op', email: 'op@x.com', status: 'active' },
    memberships: [{ organizationId: ORG, organizationName: 'Org One', role: 'OPERATOR', status: 'active' }],
    activeMemberships: [{ organizationId: ORG, organizationName: 'Org One', role: 'OPERATOR', status: 'active' }],
    selectedOrgId: ORG,
    sessionExpired: false,
    login: vi.fn(),
    logout: vi.fn(),
    refresh: vi.fn(),
    selectOrg: vi.fn(),
    acceptInvite: vi.fn(),
    ...over,
  };
}

/** fetch stub dispatching on URL path. */
function stubFetch(handlers: Record<string, { status?: number; data?: unknown }>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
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
}

function renderHome() {
  return render(
    <MemoryRouter>
      <OperatorHomePage />
    </MemoryRouter>,
  );
}

describe('OperatorHomePage (UNQU-711)', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    authState = baseAuth();
  });

  it('lists assigned counters with name/code/availability', async () => {
    stubFetch({ 'my/counters': { data: { counters: [counter()] } } });
    renderHome();
    expect(await screen.findByText('Front Desk')).toBeInTheDocument();
    expect(screen.getByText(/FD1/)).toBeInTheDocument();
    expect(screen.getByText(/Idle/)).toBeInTheDocument();
  });

  it('shows empty state when no counters assigned', async () => {
    stubFetch({ 'my/counters': { data: { counters: [] } } });
    renderHome();
    expect(await screen.findByText(/no counters are assigned/i)).toBeInTheDocument();
  });

  it('shows error + retry on fetch failure', async () => {
    stubFetch({ 'my/counters': { status: 500 } });
    renderHome();
    expect(await screen.findByText(/could not load your counters/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
  });

  it('shows pending invite with accept action', async () => {
    const acceptInvite = vi.fn().mockResolvedValue(undefined);
    authState = baseAuth({
      memberships: [
        { organizationId: ORG, organizationName: 'Org One', role: 'OPERATOR', status: 'active' },
        { organizationId: 'org-2', organizationName: 'Org Two', role: 'OPERATOR', status: 'invited' },
      ],
      activeMemberships: [{ organizationId: ORG, organizationName: 'Org One', role: 'OPERATOR', status: 'active' }],
      acceptInvite,
    });
    stubFetch({ 'my/counters': { data: { counters: [] } } });
    renderHome();
    expect(await screen.findByText(/pending invitations/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /accept/i }));
    await waitFor(() => expect(acceptInvite).toHaveBeenCalledWith('org-2'));
  });

  it('surfaces error message when acceptInvite fails', async () => {
    const acceptInvite = vi.fn().mockRejectedValue(new Error('network error'));
    authState = baseAuth({
      memberships: [
        { organizationId: ORG, organizationName: 'Org One', role: 'OPERATOR', status: 'active' },
        { organizationId: 'org-2', organizationName: 'Org Two', role: 'OPERATOR', status: 'invited' },
      ],
      activeMemberships: [{ organizationId: ORG, organizationName: 'Org One', role: 'OPERATOR', status: 'active' }],
      acceptInvite,
    });
    stubFetch({ 'my/counters': { data: { counters: [] } } });
    renderHome();
    await userEvent.click(await screen.findByRole('button', { name: /accept/i }));
    expect(await screen.findByText(/could not accept invitation/i)).toBeInTheDocument();
  });

  it('sign-out calls logout', async () => {
    const logout = vi.fn();
    authState = baseAuth({ logout });
    stubFetch({ 'my/counters': { data: { counters: [] } } });
    renderHome();
    await userEvent.click(await screen.findByRole('button', { name: /sign out/i }));
    expect(logout).toHaveBeenCalled();
  });
});
