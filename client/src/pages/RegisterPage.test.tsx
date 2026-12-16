import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import RegisterPage from './RegisterPage';
import { ApiError } from '../lib/api';
import type { MembershipInfo } from '../lib/staff';

const { registerMock, loginMock } = vi.hoisted(() => ({
  registerMock: vi.fn(),
  loginMock: vi.fn(),
}));
let authState: Record<string, unknown>;

vi.mock('../lib/staff', () => ({
  register: registerMock,
}));

vi.mock('../auth/AuthContext', () => ({
  useAuth: () => authState,
}));

function baseAuth(over: Record<string, unknown> = {}) {
  return {
    phase: 'anonymous',
    user: null,
    memberships: [],
    activeMemberships: [],
    selectedOrgId: null,
    sessionExpired: false,
    login: loginMock,
    logout: vi.fn(),
    refresh: vi.fn(),
    selectOrg: vi.fn(),
    acceptInvite: vi.fn(),
    ...over,
  };
}

function membership(over: Partial<MembershipInfo> = {}): MembershipInfo {
  return {
    organizationId: 'org1',
    organizationName: 'Acme',
    organizationSlug: 'acme',
    organizationStatus: 'active',
    role: 'ORG_ADMIN',
    status: 'active',
    ...over,
  };
}

function renderRegister() {
  return render(
    <MemoryRouter initialEntries={['/register']}>
      <Routes>
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/admin" element={<div>ADMIN DESTINATION</div>} />
        <Route path="/operator" element={<div>OPERATOR DESTINATION</div>} />
        <Route path="/login" element={<div>LOGIN PAGE</div>} />
        <Route path="/" element={<div>HOME PAGE</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

async function fillRequired() {
  await userEvent.type(screen.getByLabelText(/full name/i), 'Ada Lovelace');
  await userEvent.type(screen.getByLabelText(/email/i), 'ada@example.com');
  await userEvent.type(screen.getByLabelText(/password/i), 'secret-123');
}

describe('RegisterPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState = baseAuth();
    registerMock.mockResolvedValue({ user: { id: 'u1' }, organization: null, membership: null });
    loginMock.mockResolvedValue([]);
  });

  it('renders the registration form with optional org creation off', () => {
    renderRegister();
    expect(screen.getByRole('heading', { name: /create an account/i })).toBeInTheDocument();
    expect(screen.getByLabelText(/full name/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/organization name/i)).not.toBeInTheDocument();
  });

  it('blocks submission when required fields are missing or invalid', async () => {
    renderRegister();
    await userEvent.click(screen.getByRole('button', { name: /create account/i }));
    expect(await screen.findByText('Full name is required.')).toBeInTheDocument();
    expect(screen.getByText('Email is required.')).toBeInTheDocument();
    expect(screen.getByText('Password must be at least 8 characters.')).toBeInTheDocument();
    expect(registerMock).not.toHaveBeenCalled();
  });

  it('rejects a short password and invalid email client-side', async () => {
    renderRegister();
    await userEvent.type(screen.getByLabelText(/full name/i), 'Ada');
    await userEvent.type(screen.getByLabelText(/email/i), 'not-an-email');
    await userEvent.type(screen.getByLabelText(/password/i), 'short');
    await userEvent.click(screen.getByRole('button', { name: /create account/i }));
    expect(await screen.findByText('Enter a valid email address.')).toBeInTheDocument();
    expect(screen.getByText('Password must be at least 8 characters.')).toBeInTheDocument();
    expect(registerMock).not.toHaveBeenCalled();
  });

  it('registers a standalone account without organization and lands on operator console', async () => {
    loginMock.mockResolvedValue([]);
    renderRegister();
    await fillRequired();
    await userEvent.click(screen.getByRole('button', { name: /create account/i }));
    await waitFor(() =>
      expect(registerMock).toHaveBeenCalledWith({
        name: 'Ada Lovelace',
        email: 'ada@example.com',
        password: 'secret-123',
      }),
    );
    expect(registerMock.mock.calls[0][0]).not.toHaveProperty('organization');
    await waitFor(() => expect(loginMock).toHaveBeenCalledWith('ada@example.com', 'secret-123'));
    expect(await screen.findByText('OPERATOR DESTINATION')).toBeInTheDocument();
  });

  it('sends organization details when enabled and navigates org admins to /admin', async () => {
    loginMock.mockResolvedValue([membership()]);
    renderRegister();
    await fillRequired();
    await userEvent.click(screen.getByLabelText(/also create an organization/i));
    await userEvent.type(screen.getByLabelText(/organization name/i), 'Acme Corp');
    await userEvent.type(screen.getByLabelText(/organization slug/i), 'Acme-Corp');
    await userEvent.click(screen.getByRole('button', { name: /create account/i }));
    await waitFor(() =>
      expect(registerMock).toHaveBeenCalledWith({
        name: 'Ada Lovelace',
        email: 'ada@example.com',
        password: 'secret-123',
        organization: { name: 'Acme Corp', slug: 'acme-corp' },
      }),
    );
    expect(await screen.findByText('ADMIN DESTINATION')).toBeInTheDocument();
  });

  it('requires both organization fields when org creation is enabled', async () => {
    renderRegister();
    await fillRequired();
    await userEvent.click(screen.getByLabelText(/also create an organization/i));
    await userEvent.type(screen.getByLabelText(/organization name/i), 'Acme');
    await userEvent.click(screen.getByRole('button', { name: /create account/i }));
    expect(await screen.findByText('Organization slug is required.')).toBeInTheDocument();
    expect(registerMock).not.toHaveBeenCalled();
  });

  it('rejects an invalid or reserved organization slug client-side', async () => {
    renderRegister();
    await fillRequired();
    await userEvent.click(screen.getByLabelText(/also create an organization/i));
    await userEvent.type(screen.getByLabelText(/organization name/i), 'Acme');
    await userEvent.type(screen.getByLabelText(/organization slug/i), 'Invalid Slug');
    await userEvent.click(screen.getByRole('button', { name: /create account/i }));
    expect(
      await screen.findByText('Slug must be lowercase letters, numbers and hyphens.'),
    ).toBeInTheDocument();
    expect(registerMock).not.toHaveBeenCalled();
  });

  it('shows a friendly message on duplicate email', async () => {
    registerMock.mockRejectedValue(new ApiError('EMAIL_TAKEN', 'taken', 409));
    renderRegister();
    await fillRequired();
    await userEvent.click(screen.getByRole('button', { name: /create account/i }));
    expect(await screen.findByText('An account with this email already exists.')).toBeInTheDocument();
    expect(loginMock).not.toHaveBeenCalled();
  });

  it('shows a friendly message on duplicate organization slug', async () => {
    registerMock.mockRejectedValue(new ApiError('ORGANIZATION_SLUG_TAKEN', 'taken', 409));
    renderRegister();
    await fillRequired();
    await userEvent.click(screen.getByLabelText(/also create an organization/i));
    await userEvent.type(screen.getByLabelText(/organization name/i), 'Acme');
    await userEvent.type(screen.getByLabelText(/organization slug/i), 'acme');
    await userEvent.click(screen.getByRole('button', { name: /create account/i }));
    expect(await screen.findByText('This organization slug is already in use.')).toBeInTheDocument();
  });

  it('shows a generic message on network failure', async () => {
    registerMock.mockRejectedValue(new Error('fetch failed'));
    renderRegister();
    await fillRequired();
    await userEvent.click(screen.getByRole('button', { name: /create account/i }));
    expect(await screen.findByText(/check your connection/i)).toBeInTheDocument();
  });

  it('shows the created-account state with a login link when auto-login fails', async () => {
    loginMock.mockRejectedValue(new ApiError('INVALID_CREDENTIALS', 'bad', 401));
    renderRegister();
    await fillRequired();
    await userEvent.click(screen.getByRole('button', { name: /create account/i }));
    expect(await screen.findByRole('heading', { name: /account created/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /go to sign in/i })).toHaveAttribute('href', '/login');
  });

  it('prevents duplicate submissions while a request is in flight', async () => {
    let resolveRegister: (v: unknown) => void = () => {};
    registerMock.mockReturnValue(new Promise((res) => { resolveRegister = res; }));
    renderRegister();
    await fillRequired();
    const button = screen.getByRole('button', { name: /create account/i });
    await userEvent.click(button);
    await userEvent.click(button);
    expect(registerMock).toHaveBeenCalledTimes(1);
    resolveRegister({ user: { id: 'u1' } });
    await waitFor(() => expect(loginMock).toHaveBeenCalled());
  });

  it('redirects away when already authenticated', () => {
    authState = baseAuth({ phase: 'authenticated' });
    renderRegister();
    expect(screen.queryByRole('button', { name: /create account/i })).not.toBeInTheDocument();
    expect(screen.getByText('HOME PAGE')).toBeInTheDocument();
  });
});
