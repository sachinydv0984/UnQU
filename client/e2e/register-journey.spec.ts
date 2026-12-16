import { test, expect, type Page } from '@playwright/test';
import { api, fixtures } from './fixtures';

/**
 * Registration & onboarding E2E — drives the REAL /register UI against the
 * isolated stack (replSet + backend + Vite from global-setup). Covers
 * standalone signup, optional org creation, duplicate email/slug, password
 * validation, rapid double-submit, auto-login, and post-register navigation.
 */

const uniq = () => `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const PASSWORD = 'e2e-register-pass-1';

async function fillAccount(page: Page, email: string, password = PASSWORD) {
  await page.getByLabel(/full name/i).fill('E2E Registrant');
  await page.getByLabel(/email/i).fill(email);
  await page.getByLabel(/password/i).fill(password);
}

test.describe('registration & onboarding', () => {
  test('1+7+9: standalone registration auto-logs in and lands on operator console', async ({ page }) => {
    const email = `e2e-reg-${uniq()}@unqu.test`;
    await page.goto('/register');
    await fillAccount(page, email);
    await page.getByRole('button', { name: /create account/i }).click();

    // Auto-login: protected route reached without visiting /login, JWT stored.
    await expect(page).toHaveURL(/\/operator/);
    await expect(page.getByRole('heading', { name: 'Operator console' })).toBeVisible();
    await expect(page.getByText(/no active organization memberships/i)).toBeVisible();
    const token = await page.evaluate(() => sessionStorage.getItem('unqu.staff.accessToken'));
    expect(token).toBeTruthy();

    // Credentials work for a real login too.
    const login = await api('POST', '/auth/login', { email, password: PASSWORD });
    expect(login.ok).toBeTruthy();
    expect(login.body.data.user.email).toBe(email);
  });

  test('2+8: registration with organization lands on Admin Console', async ({ page }) => {
    const email = `e2e-reg-${uniq()}@unqu.test`;
    const slug = `e2e-org-${uniq()}`;
    await page.goto('/register');
    await fillAccount(page, email);
    await page.getByLabel(/also create an organization/i).check();
    await page.getByLabel(/organization name/i).fill('E2E Registered Org');
    await page.getByLabel(/organization slug/i).fill(slug);
    await page.getByRole('button', { name: /create account/i }).click();

    await expect(page).toHaveURL(/\/admin/);
    // AdminRoute passed: real admin nav, not the access-denied panel.
    await expect(page.getByRole('link', { name: 'Members', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: /organization/i })).toBeVisible();
    await expect(page.getByText('Access denied')).toHaveCount(0);

    // Membership is a real active ORG_ADMIN membership server-side.
    const login = await api('POST', '/auth/login', { email, password: PASSWORD });
    const me = await api('GET', '/auth/me', undefined, login.body.data.accessToken);
    const m = me.body.data.memberships.find((x: any) => x.organizationSlug === slug);
    expect(m).toMatchObject({ role: 'ORG_ADMIN', status: 'active' });
  });

  test('3: duplicate email is rejected with a friendly message', async ({ page }) => {
    const f = fixtures();
    await page.goto('/register');
    await fillAccount(page, f.email);
    await page.getByRole('button', { name: /create account/i }).click();
    await expect(page.getByText('An account with this email already exists.')).toBeVisible();
    await expect(page).toHaveURL(/\/register/);
  });

  test('4: duplicate organization slug is rejected', async ({ page }) => {
    const slug = `e2e-taken-${uniq()}`;
    // Pre-create an org with this slug via the real API.
    const first = await api('POST', '/auth/register', {
      name: 'Slug Owner',
      email: `e2e-owner-${uniq()}@unqu.test`,
      password: PASSWORD,
      organization: { name: 'Taken Org', slug },
    });
    expect(first.ok).toBeTruthy();

    await page.goto('/register');
    await fillAccount(page, `e2e-reg-${uniq()}@unqu.test`);
    await page.getByLabel(/also create an organization/i).check();
    await page.getByLabel(/organization name/i).fill('Second Org');
    await page.getByLabel(/organization slug/i).fill(slug);
    await page.getByRole('button', { name: /create account/i }).click();
    await expect(page.getByText('This organization slug is already in use.')).toBeVisible();
    await expect(page).toHaveURL(/\/register/);
  });

  test('5: short password is rejected client-side', async ({ page }) => {
    await page.goto('/register');
    await fillAccount(page, `e2e-reg-${uniq()}@unqu.test`, 'short');
    await page.getByRole('button', { name: /create account/i }).click();
    await expect(page.getByText('Password must be at least 8 characters.')).toBeVisible();
    await expect(page).toHaveURL(/\/register/);
  });

  test('6: rapid double submission creates exactly one account', async ({ page }) => {
    const email = `e2e-reg-${uniq()}@unqu.test`;
    await page.goto('/register');
    await fillAccount(page, email);

    // Fire two submit events in the same tick — the in-flight guard must
    // collapse them into a single registration request.
    await page.evaluate(() => {
      const form = document.querySelector('form');
      form?.requestSubmit();
      form?.requestSubmit();
    });

    await expect(page).toHaveURL(/\/operator/);

    // Exactly one account exists: a second registration with the same
    // email must hit EMAIL_TAKEN, and login succeeds once.
    const dup = await api('POST', '/auth/register', { name: 'Dup', email, password: PASSWORD });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('EMAIL_TAKEN');
    const login = await api('POST', '/auth/login', { email, password: PASSWORD });
    expect(login.ok).toBeTruthy();
  });
});
