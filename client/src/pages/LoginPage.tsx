import { FormEvent, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { ApiError } from '../lib/api';

/** UNQU-711 — staff login. Uses the existing /auth/login contract; no
 *  registration or org onboarding here (admin console scope). */
export default function LoginPage() {
  const { phase, login, sessionExpired } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { from?: string; expired?: boolean } | null)?.from ?? '/operator';
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [phase2, setPhase2] = useState<'idle' | 'submitting' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);

  if (phase === 'authenticated') {
    return <Navigate to={from} replace />;
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (phase2 === 'submitting') return;
    setPhase2('submitting');
    setError(null);
    try {
      await login(email.trim(), password);
      navigate(from, { replace: true });
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 401
          ? 'Invalid email or password.'
          : 'Login failed. Check your connection and try again.',
      );
      setPhase2('error');
    }
  }

  return (
    <section className="mx-auto max-w-md rounded-lg border bg-white p-6">
      <h1 className="text-xl font-semibold">Operator sign in</h1>
      {(sessionExpired || (location.state as { expired?: boolean } | null)?.expired) && (
        <p className="mt-2 text-sm text-amber-700">Your session expired — please sign in again.</p>
      )}
      <form onSubmit={onSubmit} className="mt-4 space-y-4">
        <label className="block text-sm">
          Email
          <input
            type="email"
            required
            autoComplete="username"
            className="mt-1 w-full rounded border px-3 py-2"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        <label className="block text-sm">
          Password
          <input
            type="password"
            required
            autoComplete="current-password"
            className="mt-1 w-full rounded border px-3 py-2"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {error && <p className="text-sm text-red-600">{error}</p>}
        <button
          type="submit"
          disabled={phase2 === 'submitting'}
          className="w-full rounded bg-blue-600 px-4 py-2 text-white disabled:opacity-50"
        >
          {phase2 === 'submitting' ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
      <p className="mt-4 text-sm text-gray-600">
        New here?{' '}
        <Link to="/register" className="text-blue-600 underline">
          Create an account
        </Link>
      </p>
    </section>
  );
}
