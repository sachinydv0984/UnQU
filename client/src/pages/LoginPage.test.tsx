import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import LoginPage from './LoginPage';
import { ApiError } from '../lib/api';

const loginMock = vi.fn();
let authState: Record<string, unknown>;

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

function renderLogin() {
  return render(
    <MemoryRouter initialEntries={['/login']}>
      <LoginPage />
    </MemoryRouter>,
  );
}

describe('LoginPage (UNQU-711)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState = baseAuth();
  });

  it('renders email/password form and submits credentials', async () => {
    loginMock.mockResolvedValue(undefined);
    renderLogin();
    await userEvent.type(screen.getByLabelText(/email/i), 'op@x.com');
    await userEvent.type(screen.getByLabelText(/password/i), 'secret-123');
    await userEvent.click(screen.getByRole('button', { name: /sign in/i }));
    await waitFor(() => expect(loginMock).toHaveBeenCalledWith('op@x.com', 'secret-123'));
  });

  it('shows invalid-credentials message on 401', async () => {
    loginMock.mockRejectedValue(new ApiError('INVALID_CREDENTIALS', 'Invalid email or password', 401));
    renderLogin();
    await userEvent.type(screen.getByLabelText(/email/i), 'op@x.com');
    await userEvent.type(screen.getByLabelText(/password/i), 'wrong');
    await userEvent.click(screen.getByRole('button', { name: /sign in/i }));
    expect(await screen.findByText('Invalid email or password.')).toBeInTheDocument();
  });

  it('shows generic message on network failure', async () => {
    loginMock.mockRejectedValue(new Error('fetch failed'));
    renderLogin();
    await userEvent.type(screen.getByLabelText(/email/i), 'op@x.com');
    await userEvent.type(screen.getByLabelText(/password/i), 'secret-123');
    await userEvent.click(screen.getByRole('button', { name: /sign in/i }));
    expect(await screen.findByText(/check your connection/i)).toBeInTheDocument();
  });

  it('redirects away when already authenticated', () => {
    authState = baseAuth({ phase: 'authenticated' });
    render(
      <MemoryRouter initialEntries={['/login']}>
        <LoginPage />
      </MemoryRouter>,
    );
    // Navigate renders nothing of the form
    expect(screen.queryByRole('button', { name: /sign in/i })).not.toBeInTheDocument();
  });

  it('shows session-expired notice when flagged', () => {
    authState = baseAuth({ sessionExpired: true });
    renderLogin();
    expect(screen.getByText(/session expired/i)).toBeInTheDocument();
  });
});
