import { test, expect } from '@playwright/test';
import { fixtures, issuePublicTicket } from './fixtures';

/**
 * UNQU-711 — Operator Console E2E. Drives the REAL browser UI: login →
 * assigned counters → counter workspace → call-next → serve → complete,
 * plus realtime queue updates and auth guarding. The seeded operator is
 * provisioned through the real API in global-setup (register → invite →
 * accept → counter assignment), so this exercises the full onboarding path.
 */

async function loginAsOperator(page: import('@playwright/test').Page) {
  const f = fixtures();
  await page.goto('/login');
  await page.getByLabel(/email/i).fill(f.operator.email);
  await page.getByLabel(/password/i).fill(f.operator.password);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).toHaveURL(/\/operator/);
}

test.describe('operator console (UNQU-711)', () => {
  test('unauthenticated /operator redirects to login', async ({ page }) => {
    await page.goto('/operator');
    await expect(page).toHaveURL(/\/login/);
  });

  test('invalid credentials show error, stay on login', async ({ page }) => {
    const f = fixtures();
    await page.goto('/login');
    await page.getByLabel(/email/i).fill(f.operator.email);
    await page.getByLabel(/password/i).fill('wrong-password');
    await page.getByRole('button', { name: /sign in/i }).click();
    await expect(page.getByText('Invalid email or password.')).toBeVisible();
    await expect(page).toHaveURL(/\/login/);
  });

  test('full queue operation journey via UI: call → serve → complete', async ({ page }) => {
    const f = fixtures();
    test.setTimeout(120_000);

    // Seed one waiting ticket via the public API (customer path).
    const issue = await issuePublicTicket(f.eventId);
    expect(issue.ok).toBeTruthy();
    const token = issue.body.data.ticket.token as string;

    await loginAsOperator(page);
    await expect(page.getByRole('heading', { name: 'Operator console' })).toBeVisible();
    await page.getByRole('link', { name: /counter 1/i }).click();
    await expect(page).toHaveURL(new RegExp(`/operator/counters/${f.counterId}`));
    await expect(page.getByRole('button', { name: /call next ticket/i })).toBeVisible();
    await expect(page.getByText('Live updates connected')).toBeVisible({ timeout: 20_000 });

    // Waiting queue shows the issued token.
    await expect(page.getByText(token)).toBeVisible();

    // Call next → current ticket becomes CALLED.
    await page.getByRole('button', { name: /call next ticket/i }).click();
    await expect(page.getByText('Called', { exact: false }).first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: /start serving/i })).toBeVisible();

    // Serve → SERVING → Complete → back to empty current.
    await page.getByRole('button', { name: /start serving/i }).click();
    await expect(page.getByRole('button', { name: /^complete$/i })).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: /^complete$/i }).click();
    await expect(page.getByText(/no ticket is currently called/i)).toBeVisible({ timeout: 15_000 });
  });

  test('waiting queue updates live via socket (no reload)', async ({ page }) => {
    const f = fixtures();
    test.setTimeout(120_000);

    await loginAsOperator(page);
    await page.getByRole('link', { name: /counter 1/i }).click();
    await expect(page.getByText('Live updates connected')).toBeVisible({ timeout: 20_000 });

    // Issue AFTER the workspace is open — queue:updated → refetch → token appears.
    const issue = await issuePublicTicket(f.eventId);
    expect(issue.ok).toBeTruthy();
    const token = issue.body.data.ticket.token as string;
    await expect(page.getByText(token)).toBeVisible({ timeout: 20_000 });
  });
});
