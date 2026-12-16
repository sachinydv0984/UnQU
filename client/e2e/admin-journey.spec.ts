import { expect, test } from '@playwright/test';
import { fixtures } from './fixtures';

/**
 * UNQU-712 — admin console journey against the real backend.
 * Admin fixture (fixtures.email/password) is the ORG_ADMIN that global-setup
 * used to seed org/event/workflow/counter; the operator fixture proves
 * role separation (operator must NOT reach /admin).
 */

async function loginAsAdmin(page: import('@playwright/test').Page) {
  const f = fixtures();
  await page.goto('/login');
  await page.getByLabel(/email/i).fill(f.email);
  await page.getByLabel(/password/i).fill(f.password);
  await page.getByRole('button', { name: /sign in/i }).click();
  await page.waitForURL('**/operator');
}

test.describe('admin console (UNQU-712)', () => {
  test('unauthenticated /admin redirects to login', async ({ page }) => {
    await page.goto('/admin');
    await page.waitForURL('**/login');
  });

  test('operator is denied admin access', async ({ page }) => {
    const f = fixtures();
    await page.goto('/login');
    await page.getByLabel(/email/i).fill(f.operator.email);
    await page.getByLabel(/password/i).fill(f.operator.password);
    await page.getByRole('button', { name: /sign in/i }).click();
    await page.waitForURL('**/operator');
    await page.goto('/admin');
    await expect(page.getByText('Access denied')).toBeVisible();
  });

  test('admin journey: overview → event → workflow → counters → members', async ({ page }) => {
    const f = fixtures();
    await loginAsAdmin(page);

    // Overview
    await page.goto('/admin');
    await expect(page.getByRole('heading', { name: 'Organization' })).toBeVisible();
    await expect(page.getByText('active').first()).toBeVisible();

    // Events list shows seeded event
    await page.goto('/admin/events');
    await expect(page.getByRole('heading', { name: 'Events' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'E2E Event' })).toBeVisible();

    // Event detail: edit + lifecycle area
    await page.getByRole('link', { name: 'E2E Event' }).click();
    await expect(page.getByRole('heading', { name: 'E2E Event' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Edit' })).toBeVisible();

    // Workflows list → seeded workflow → version history with steps
    await page.getByRole('link', { name: 'Workflows →' }).click();
    await expect(page.getByRole('heading', { name: 'Workflows' })).toBeVisible();
    await page.getByRole('link', { name: 'E2E Workflow' }).click();
    await expect(page.getByRole('heading', { name: 'E2E Workflow' })).toBeVisible();
    await expect(page.getByText('ACTIVE', { exact: true })).toBeVisible();
    await expect(page.getByText('step-a')).toBeVisible();
    await expect(page.getByText('Published versions are immutable.')).toBeVisible();

    // Counters list shows seeded counter + operator assignment
    await page.goto(`/admin/events/${f.eventId}/counters`);
    await expect(page.getByRole('heading', { name: 'Counters' })).toBeVisible();
    await expect(page.getByText(/steps:/).first()).toBeVisible();
    // expand operators panel → seeded operator assignment visible
    await page.getByRole('button', { name: 'Operators' }).first().click();
    await expect(page.getByText('E2E Operator').first()).toBeVisible({ timeout: 10000 });

    // Members list shows admin + operator
    await page.goto('/admin/members');
    await expect(page.getByRole('heading', { name: 'Members' })).toBeVisible();
    await expect(page.getByText(f.email)).toBeVisible();
    await expect(page.getByText(f.operator.email)).toBeVisible();
  });

  test('admin can create an event via UI', async ({ page }) => {
    await loginAsAdmin(page);
    await page.goto('/admin/events');
    await page.getByRole('button', { name: 'New event' }).click();
    await page.getByLabel(/Name/).fill(`UI Event ${Date.now()}`);
    await page.getByRole('button', { name: 'Create event' }).click();
    await expect(page.getByRole('link', { name: /UI Event/ })).toBeVisible();
  });
});
