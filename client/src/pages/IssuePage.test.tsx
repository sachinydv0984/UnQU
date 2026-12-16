import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import IssuePage from './IssuePage';

const EVENT_ID = '0123456789abcdef01234567';

function mockFetch(status = 201, body?: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: status < 400,
      status,
      json: async () =>
        body ?? {
          success: true,
          data: {
            ticket: { token: 'TKT-3', status: 'WAITING', currentStepKey: 'a' },
            lookupToken: 'lt-123',
            trackingUrl: 'http://x/track?token=lt-123',
          },
        },
    })),
  );
}

function renderIssue(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <IssuePage />
    </MemoryRouter>,
  );
}

describe('IssuePage (UNQU-701)', () => {
  beforeEach(() => vi.unstubAllGlobals());

  it('missing/invalid event param → guidance, no form submit', async () => {
    mockFetch();
    renderIssue('/issue');
    expect(await screen.findByText(/issuance link/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /get token/i })).not.toBeInTheDocument();
  });

  it('issues ticket and shows token + track link', async () => {
    mockFetch();
    renderIssue(`/issue?event=${EVENT_ID}`);
    await userEvent.click(await screen.findByRole('button', { name: /get token/i }));
    expect(await screen.findByText('TKT-3')).toBeInTheDocument();
    const link = screen.getByRole('link', { name: /track my ticket/i });
    expect(link).toHaveAttribute('href', '/track?token=lt-123');
    // POST went to public endpoint with idempotency key
    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(String(init.body)).toContain('idempotencyKey');
  });

  it('409 → friendly error, stays on form', async () => {
    mockFetch(409, { success: false, error: { code: 'EVENT_NOT_ACTIVE', message: 'x' } });
    renderIssue(`/issue?event=${EVENT_ID}`);
    await userEvent.click(await screen.findByRole('button', { name: /get token/i }));
    await waitFor(() => expect(screen.getByText(/not available/i)).toBeInTheDocument());
  });
});
