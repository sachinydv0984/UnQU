import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AdminRoute from '../../components/AdminRoute';
import AdminOverviewPage from './AdminOverviewPage';
import AdminEventsPage from './AdminEventsPage';
import AdminEventDetailPage from './AdminEventDetailPage';
import AdminMembersPage from './AdminMembersPage';
import AdminWorkflowPage from './AdminWorkflowPage';

let authState: Record<string, unknown>;

vi.mock('../../auth/AuthContext', () => ({
  useAuth: () => authState,
}));

const ORG = 'org-1';

function baseAuth(over: Record<string, unknown> = {}) {
  return {
    phase: 'authenticated',
    user: { id: 'admin-1', name: 'Admin', email: 'admin@x.com', status: 'active' },
    memberships: [{ organizationId: ORG, organizationName: 'Org One', role: 'ORG_ADMIN', status: 'active' }],
    activeMemberships: [{ organizationId: ORG, organizationName: 'Org One', role: 'ORG_ADMIN', status: 'active' }],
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

const org = { id: ORG, name: 'Org One', slug: 'org-one', status: 'active' };
const event = {
  id: 'e1', organizationId: ORG, name: 'Job Fair', description: null,
  status: 'active', tokenPrefix: 'TKT', activeFrom: null, activeUntil: null, settings: null,
};

describe('AdminRoute guard', () => {
  beforeEach(() => {
    authState = baseAuth();
    vi.unstubAllGlobals();
  });

  it('renders children for active ORG_ADMIN', async () => {
    stubFetch({});
    render(
      <MemoryRouter initialEntries={['/admin']}>
        <Routes>
          <Route element={<AdminRoute />}>
            <Route path="/admin" element={<div>admin content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('admin content')).toBeTruthy();
  });

  it('denies OPERATOR role', async () => {
    authState = baseAuth({
      memberships: [{ organizationId: ORG, organizationName: 'Org One', role: 'OPERATOR', status: 'active' }],
      activeMemberships: [{ organizationId: ORG, organizationName: 'Org One', role: 'OPERATOR', status: 'active' }],
    });
    render(
      <MemoryRouter initialEntries={['/admin']}>
        <Routes>
          <Route element={<AdminRoute />}>
            <Route path="/admin" element={<div>admin content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('Access denied')).toBeTruthy();
    expect(screen.queryByText('admin content')).toBeNull();
  });
});

describe('AdminOverviewPage', () => {
  beforeEach(() => {
    authState = baseAuth();
    vi.unstubAllGlobals();
  });

  it('shows organization info', async () => {
    stubFetch({ '/api/v1/organizations/org-1': { data: { organization: org } } });
    render(<MemoryRouter><AdminOverviewPage /></MemoryRouter>);
    expect(await screen.findByText('Org One')).toBeTruthy();
    expect(screen.getByText('org-one')).toBeTruthy();
    expect(screen.getByText('active')).toBeTruthy();
  });
});

describe('AdminEventsPage', () => {
  beforeEach(() => {
    authState = baseAuth();
    vi.unstubAllGlobals();
  });

  it('lists events and creates one', async () => {
    const calls: { url: string; method: string; body: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        calls.push({ url, method, body: String(init?.body ?? '') });
        if (url.includes('/events') && method === 'GET') {
          return { ok: true, status: 200, json: async () => ({ success: true, data: { events: [event] } }) } as Response;
        }
        if (url.includes('/events') && method === 'POST') {
          return { ok: true, status: 201, json: async () => ({ success: true, data: { event } }) } as Response;
        }
        return { ok: false, status: 404, json: async () => ({ success: false, error: { code: 'X', message: 'nf' } }) } as Response;
      }),
    );
    render(<MemoryRouter><AdminEventsPage /></MemoryRouter>);
    expect(await screen.findByText('Job Fair')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'New event' }));
    await userEvent.type(screen.getByLabelText(/Name/), 'New Conf');
    await userEvent.click(screen.getByRole('button', { name: 'Create event' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.url.includes('/events') && c.body.includes('New Conf'))).toBe(true),
    );
  });
});

describe('AdminMembersPage', () => {
  beforeEach(() => {
    authState = baseAuth();
    vi.unstubAllGlobals();
  });

  it('lists members with role/status and hides self-actions', async () => {
    stubFetch({
      '/members': {
        data: {
          members: [
            { id: 'm1', userId: 'admin-1', role: 'ORG_ADMIN', status: 'active', user: { id: 'admin-1', name: 'Admin', email: 'admin@x.com' } },
            { id: 'm2', userId: 'u2', role: 'OPERATOR', status: 'invited', user: { id: 'u2', name: 'Op', email: 'op@x.com' } },
          ],
        },
      },
    });
    render(<MemoryRouter><AdminMembersPage /></MemoryRouter>);
    expect(await screen.findByText('admin@x.com')).toBeTruthy();
    expect(screen.getByText('op@x.com')).toBeTruthy();
    expect(screen.getByText('(you)')).toBeTruthy();
    expect(screen.getByText('invited')).toBeTruthy();
    // invited member still shows Remove (not self); self row has no Remove
    expect(screen.getAllByRole('button', { name: 'Remove' })).toHaveLength(1);
  });
});

describe('AdminWorkflowPage lifecycle', () => {
  beforeEach(() => {
    authState = baseAuth();
    vi.unstubAllGlobals();
  });

  const workflow = {
    id: 'w1', organizationId: ORG, eventId: 'e1', name: 'Main', status: 'active', activeVersionId: 'v1',
  };
  const v1 = {
    id: 'v1', organizationId: ORG, workflowId: 'w1', versionNumber: 1, status: 'PUBLISHED',
    publishedAt: '2026-01-01T00:00:00Z', publishedBy: null,
    steps: [{ key: 'a', name: 'Step A', position: 0, estimatedDurationSec: 60, enabled: true, counterIds: [] }],
  };
  const v2 = {
    id: 'v2', organizationId: ORG, workflowId: 'w1', versionNumber: 2, status: 'DRAFT',
    publishedAt: null, publishedBy: null, steps: [],
  };

  it('shows ACTIVE marker, DRAFT editable controls, PUBLISHED immutability note', async () => {
    stubFetch({
      '/api/v1/workflows/w1': { data: { workflow, versions: [v1, v2] } },
      '/api/v1/events/e1/counters': { data: { counters: [] } },
    });
    render(<MemoryRouter initialEntries={['/admin/workflows/w1']}><Routes><Route path="/admin/workflows/:workflowId" element={<AdminWorkflowPage />} /></Routes></MemoryRouter>);

    expect(await screen.findByText('ACTIVE')).toBeTruthy();
    expect(screen.getByText('Published versions are immutable.')).toBeTruthy();
    // DRAFT card offers Add step + Publish; PUBLISHED non-active would offer Set active (v1 is active → none)
    expect(screen.getByRole('button', { name: 'Add step' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Publish' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Set active' })).toBeNull();
    // published version has no edit controls
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  });

  it('hides New draft version when workflow is archived', async () => {
    stubFetch({
      '/api/v1/workflows/w1': { data: { workflow: { ...workflow, status: 'archived' }, versions: [v1] } },
      '/api/v1/events/e1/counters': { data: { counters: [] } },
    });
    render(<MemoryRouter initialEntries={['/admin/workflows/w1']}><Routes><Route path="/admin/workflows/:workflowId" element={<AdminWorkflowPage />} /></Routes></MemoryRouter>);

    expect(await screen.findByText('Archived workflows are terminal.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New draft version' })).toBeNull();
  });
});

describe('AdminEventDetailPage (BUG-003)', () => {
  beforeEach(() => {
    authState = baseAuth();
    vi.unstubAllGlobals();
  });

  it('clears description with empty string (not null) and skips no-op PATCH', async () => {
    const evWithDesc = {
      ...event,
      description: 'Initial desc',
      activeFrom: '2026-12-14T10:00:00.000Z',
      activeUntil: '2026-12-14T12:00:00.000Z',
    };
    const patches: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/events/e1') && method === 'PATCH') {
          patches.push(String(init?.body ?? ''));
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true, data: { event: { ...evWithDesc, description: '' } } }),
          } as Response;
        }
        if (url.includes('/events/e1') && method === 'GET') {
          return { ok: true, status: 200, json: async () => ({ success: true, data: { event: evWithDesc } }) } as Response;
        }
        return { ok: false, status: 404, json: async () => ({ success: false, error: { code: 'X', message: 'nf' } }) } as Response;
      }),
    );

    render(<MemoryRouter initialEntries={['/admin/events/e1']}><Routes><Route path="/admin/events/:eventId" element={<AdminEventDetailPage />} /></Routes></MemoryRouter>);
    expect(await screen.findByText('Initial desc')).toBeTruthy();

    // No-op save closes editor without sending empty PATCH
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patches).toHaveLength(0);

    // Clearing description sends "" (not null) and does NOT shift activeFrom/activeUntil
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const descInput = screen.getByLabelText('Description');
    await userEvent.clear(descInput);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(patches).toHaveLength(1));
    const parsed = JSON.parse(patches[0]) as Record<string, unknown>;
    expect(parsed).toEqual({ description: '' });
  });
});
