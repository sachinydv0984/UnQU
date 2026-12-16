import { test, expect } from '@playwright/test';
import {
  fixtures,
  issueStaffTicket,
  issuePublicTicket,
  provisionEvent,
  callNext,
  serveTicket,
  completeTicket,
} from './fixtures';

/**
 * UNQU-904 — customer-facing E2E. The staff/admin UI does not exist yet
 * (only /issue + /track are implemented), so queue transitions are driven
 * through the real REST API while the BROWSER verifies issuance UI,
 * tracking UI, realtime Socket.IO updates, and resync — the actual
 * user-visible contract. Staff-UI journeys are documented as gaps.
 * Each queue-op test provisions its own event → isolated FIFO.
 */

test.describe('customer queue journey (UNQU-904)', () => {
  test('issuance UI → token → track link → live WAITING state', async ({ page }) => {
    const f = fixtures();
    await page.goto(`/issue?event=${f.eventId}`);
    await page.getByRole('button', { name: 'Get token' }).click();

    await expect(page.getByRole('heading', { name: 'Your token' })).toBeVisible();
    const tokenEl = page.locator('p.text-5xl');
    await expect(tokenEl).toHaveText(/^[A-Z]+-\d+$/);
    const trackLink = page.getByRole('link', { name: 'Track my ticket' });
    await expect(trackLink).toBeVisible();

    await trackLink.click();
    await expect(page).toHaveURL(/\/track\?token=/);
    await expect(page.getByText('Waiting', { exact: true })).toBeVisible();
    await expect(page.getByText(/Position \d+ of \d+ waiting/)).toBeVisible();
    await expect(page.getByText('Live updates connected')).toBeVisible({ timeout: 20_000 });
  });

  test('realtime: WAITING → CALLED → SERVING → DONE reflected live on track page', async ({ page }) => {
    const f = fixtures();
    const ev = await provisionEvent(f.token, f.orgId);
    const issue = await issueStaffTicket(ev.eventId, f.token);
    expect(issue.status).toBe(201);
    const ticketId = issue.body.data.ticket.id as string;
    const lookupToken = issue.body.data.lookupToken as string;

    await page.goto(`/track?token=${lookupToken}`);
    await expect(page.getByText('Waiting', { exact: true })).toBeVisible();
    await expect(page.getByText(/Position 1 of 1 waiting/)).toBeVisible();
    await expect(page.getByText('Live updates connected')).toBeVisible({ timeout: 20_000 });

    const cn = await callNext(ev.counterId, f.token);
    expect(cn.status).toBe(200);
    // call-next contract: { ticket: ticketView, counter: counterView } —
    // assert the claimed ticket is the one issued above, not just "a ticket".
    expect(cn.body.data.ticket?.id).toBe(ticketId);
    await expect(page.getByText('Called — please proceed')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/Position \d+ of/)).toHaveCount(0);

    await serveTicket(ticketId, f.token);
    await expect(page.getByText('Being served')).toBeVisible({ timeout: 20_000 });

    await completeTicket(ticketId, f.token);
    await expect(page.getByText('Completed')).toBeVisible({ timeout: 20_000 });
  });

  test('queue position reflects FIFO order for second ticket', async ({ page }) => {
    const f = fixtures();
    const ev = await provisionEvent(f.token, f.orgId);
    const i1 = await issuePublicTicket(ev.eventId);
    const i2 = await issuePublicTicket(ev.eventId);
    expect(i1.status).toBe(201);
    expect(i2.status).toBe(201);

    await page.goto(`/track?token=${i2.body.data.lookupToken}`);
    await expect(page.getByText('Waiting', { exact: true })).toBeVisible();
    await expect(page.getByText('Position 2 of 2 waiting')).toBeVisible();
  });

  test('refresh restores authoritative state; invalid credential handled safely', async ({ page }) => {
    const f = fixtures();
    const ev = await provisionEvent(f.token, f.orgId);
    const issue = await issueStaffTicket(ev.eventId, f.token);
    const lookupToken = issue.body.data.lookupToken as string;

    await page.goto(`/track?token=${lookupToken}`);
    await expect(page.getByText('Waiting', { exact: true })).toBeVisible();

    await callNext(ev.counterId, f.token);
    await page.reload();
    await expect(page.getByText('Called — please proceed')).toBeVisible({ timeout: 20_000 });

    await page.goto('/track?token=not-a-real-token');
    await expect(page.getByText('This tracking link is invalid.')).toBeVisible({ timeout: 20_000 });
  });

  test('issuance page: missing/invalid event param shows guidance, not a crash', async ({ page }) => {
    await page.goto('/issue');
    await expect(page.getByText('Open the issuance link provided by the event organizer.')).toBeVisible();

    await page.goto('/issue?event=not-valid');
    await expect(page.getByText('Open the issuance link provided by the event organizer.')).toBeVisible();

    await page.goto('/issue?event=ffffffffffffffffffffffff');
    await page.getByRole('button', { name: 'Get token' }).click();
    await expect(page.getByText(/could not issue|not available/i)).toBeVisible({ timeout: 20_000 });
  });

  test('tenant isolation: public surface exposes no org internals; staff token required for ops', async ({ request }) => {
    const f = fixtures();
    const pub = await issuePublicTicket(f.eventId);
    const lookup = await request.get(
      `${f.apiBase}/public/tickets/lookup?token=${pub.body.data.lookupToken}`,
    );
    expect(lookup.ok()).toBe(true);
    const bodyText = JSON.stringify(lookup.body());
    expect(bodyText).not.toContain(f.orgId);
    expect(bodyText).not.toContain('lookupToken');

    const anon = await request.get(`${f.apiBase}/events/${f.eventId}/queue`);
    expect(anon.status()).toBe(401);
    const asCustomer = await request.get(`${f.apiBase}/events/${f.eventId}/queue`, {
      headers: { authorization: `Bearer ${pub.body.data.lookupToken}` },
    });
    expect(asCustomer.status()).toBe(401);
  });
});
