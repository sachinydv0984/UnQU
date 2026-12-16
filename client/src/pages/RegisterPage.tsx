import { FormEvent, useRef, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { ApiError } from '../lib/api';
import { register, type MembershipInfo, type RegisterInput } from '../lib/staff';

/**
 * Registration + optional organization bootstrap.
 *
 * POST /auth/register creates the user (and org + ORG_ADMIN membership
 * atomically when organization details are supplied) but returns no token —
 * we then go through the normal login() path so /auth/me loads real
 * memberships and org selection stays in AuthContext. Backend validation
 * (Zod schema, rate limits, RBAC) remains authoritative; client checks are
 * advisory UX only. No role/status/permission fields are ever sent.
 */

// Mirrors server RESERVED_ORG_SLUGS (organization.model.ts) — advisory only;
// the backend re-validates and is the authority.
const RESERVED_SLUGS = new Set([
  'admin', 'api', 'app', 'assets', 'auth', 'billing', 'cdn', 'dashboard',
  'docs', 'help', 'login', 'mail', 'register', 'settings', 'static',
  'status', 'support', 'www',
]);
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface FieldErrors {
  name?: string;
  email?: string;
  password?: string;
  orgName?: string;
  orgSlug?: string;
}

function validate(fields: {
  name: string;
  email: string;
  password: string;
  createOrg: boolean;
  orgName: string;
  orgSlug: string;
}): FieldErrors {
  const errors: FieldErrors = {};
  const name = fields.name.trim();
  const email = fields.email.trim();
  if (!name) errors.name = 'Full name is required.';
  else if (name.length > 100) errors.name = 'Name must be 100 characters or fewer.';
  if (!email) errors.email = 'Email is required.';
  else if (!EMAIL_PATTERN.test(email) || email.length > 254) errors.email = 'Enter a valid email address.';
  if (fields.password.length < 8) errors.password = 'Password must be at least 8 characters.';
  else if (fields.password.length > 128) errors.password = 'Password must be 128 characters or fewer.';
  if (fields.createOrg) {
    const orgName = fields.orgName.trim();
    const slug = fields.orgSlug.trim().toLowerCase();
    if (!orgName) errors.orgName = 'Organization name is required.';
    else if (orgName.length > 120) errors.orgName = 'Organization name must be 120 characters or fewer.';
    if (!slug) errors.orgSlug = 'Organization slug is required.';
    else if (!SLUG_PATTERN.test(slug))
      errors.orgSlug = 'Slug must be lowercase letters, numbers and hyphens.';
    else if (RESERVED_SLUGS.has(slug)) errors.orgSlug = 'This slug is reserved.';
  }
  return errors;
}

function registerErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.code) {
      case 'EMAIL_TAKEN':
        return 'An account with this email already exists.';
      case 'ORGANIZATION_SLUG_TAKEN':
        return 'This organization slug is already in use.';
      case 'VALIDATION_ERROR':
        return 'Some fields were rejected by the server. Please review and try again.';
      case 'RATE_LIMITED':
      case 'TOO_MANY_REQUESTS':
        return 'Too many attempts. Please wait a few minutes and try again.';
      default:
        break;
    }
  }
  return 'Registration failed. Check your connection and try again.';
}

/** Fresh registrations have at most one membership, so an active ORG_ADMIN
 *  membership means the user just bootstrapped an org → admin console.
 *  Everyone else lands on the operator console, which renders an explicit
 *  empty/invite state for users without usable memberships. */
function destinationFor(memberships: MembershipInfo[]): string {
  return memberships.some((m) => m.status === 'active' && m.role === 'ORG_ADMIN')
    ? '/admin'
    : '/operator';
}

export default function RegisterPage() {
  const { phase, login } = useAuth();
  const navigate = useNavigate();
  // Set once registration succeeds, before login() flips auth phase — the
  // authenticated redirect below must not fire, or it races our explicit
  // post-register navigation and wins (verified via E2E: landed on '/').
  const registeredRef = useRef(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [createOrg, setCreateOrg] = useState(false);
  const [orgName, setOrgName] = useState('');
  const [orgSlug, setOrgSlug] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [registered, setRegistered] = useState(false);

  if (phase === 'authenticated' && !registeredRef.current) {
    return <Navigate to="/" replace />;
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (submittingRef.current) return;
    const fieldErrors = validate({ name, email, password, createOrg, orgName, orgSlug });
    setErrors(fieldErrors);
    if (Object.keys(fieldErrors).length > 0) return;

    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const input: RegisterInput = {
        name: name.trim(),
        email: email.trim(),
        password,
      };
      if (createOrg) {
        input.organization = { name: orgName.trim(), slug: orgSlug.trim().toLowerCase() };
      }
      await register(input);
      registeredRef.current = true;
    } catch (err) {
      setSubmitError(registerErrorMessage(err));
      submittingRef.current = false;
      setSubmitting(false);
      return;
    }

    // Account exists — establish the session via the normal login path.
    // applyMe() flips phase to 'authenticated' mid-call; registeredRef
    // suppresses the generic redirect so this navigation wins.
    try {
      const memberships = await login(email.trim(), password);
      navigate(destinationFor(memberships), { replace: true });
    } catch {
      setRegistered(true);
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  if (registered) {
    return (
      <section className="mx-auto max-w-md rounded-lg border bg-white p-6 text-center">
        <h1 className="text-xl font-semibold">Account created</h1>
        <p className="mt-2 text-sm text-gray-600">
          Your account was created successfully, but automatic sign-in failed.
          Please sign in with your new credentials.
        </p>
        <Link to="/login" className="mt-4 inline-block rounded bg-blue-600 px-4 py-2 text-white">
          Go to sign in
        </Link>
      </section>
    );
  }

  const inputCls = 'mt-1 w-full rounded border px-3 py-2';
  const errCls = 'mt-1 text-sm text-red-600';

  return (
    <section className="mx-auto max-w-md rounded-lg border bg-white p-6">
      <h1 className="text-xl font-semibold">Create an account</h1>
      <p className="mt-1 text-sm text-gray-600">
        Register to manage queues, or create your own organization.
      </p>
      <form onSubmit={onSubmit} className="mt-4 space-y-4" noValidate>
        <label className="block text-sm">
          Full name
          <input
            type="text"
            required
            autoComplete="name"
            className={inputCls}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {errors.name && <p className={errCls}>{errors.name}</p>}
        <label className="block text-sm">
          Email
          <input
            type="email"
            required
            autoComplete="username"
            className={inputCls}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        {errors.email && <p className={errCls}>{errors.email}</p>}
        <label className="block text-sm">
          Password
          <input
            type="password"
            required
            minLength={8}
            autoComplete="new-password"
            className={inputCls}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {errors.password && <p className={errCls}>{errors.password}</p>}

        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={createOrg}
            onChange={(e) => setCreateOrg(e.target.checked)}
          />
          Also create an organization (you become its admin)
        </label>

        {createOrg && (
          <div className="space-y-4 rounded border p-4">
            <label className="block text-sm">
              Organization name
              <input
                type="text"
                required={createOrg}
                autoComplete="organization"
                className={inputCls}
                value={orgName}
                onChange={(e) => setOrgName(e.target.value)}
              />
            </label>
            {errors.orgName && <p className={errCls}>{errors.orgName}</p>}
            <label className="block text-sm">
              Organization slug
              <input
                type="text"
                required={createOrg}
                autoComplete="off"
                placeholder="my-organization"
                className={inputCls}
                value={orgSlug}
                onChange={(e) => setOrgSlug(e.target.value)}
              />
            </label>
            {errors.orgSlug && <p className={errCls}>{errors.orgSlug}</p>}
            <p className="text-xs text-gray-500">
              Lowercase letters, numbers and hyphens. Cannot be changed later.
            </p>
          </div>
        )}

        {submitError && <p className="text-sm text-red-600">{submitError}</p>}
        <button
          type="submit"
          disabled={submitting}
          className="w-full rounded bg-blue-600 px-4 py-2 text-white disabled:opacity-50"
        >
          {submitting ? 'Creating account…' : 'Create account'}
        </button>
      </form>
      <p className="mt-4 text-sm text-gray-600">
        Already have an account?{' '}
        <Link to="/login" className="text-blue-600 underline">
          Sign in
        </Link>
      </p>
    </section>
  );
}
