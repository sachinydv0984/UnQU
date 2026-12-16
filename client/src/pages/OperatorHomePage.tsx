import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { myCounters, type StaffCounter } from '../lib/staff';
import { ApiError } from '../lib/api';

type Phase = 'loading' | 'ready' | 'error';

const STATUS_LABEL: Record<string, string> = {
  active: 'Active',
  disabled: 'Disabled',
};

/** UNQU-711 — operator home: assigned counters for the selected org. */
export default function OperatorHomePage() {
  const { user, memberships, activeMemberships, selectedOrgId, selectOrg, logout, acceptInvite, refresh } = useAuth();
  const [phase, setPhase] = useState<Phase>('loading');
  const [counters, setCounters] = useState<StaffCounter[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const [accepting, setAccepting] = useState<string | null>(null);

  const orgName = (id: string) =>
    memberships.find((m) => m.organizationId === id)?.organizationName ?? id;

  const load = useCallback(async () => {
    if (!selectedOrgId) {
      setPhase('ready');
      setCounters([]);
      return;
    }
    setPhase('loading');
    setError(null);
    try {
      const res = await myCounters(selectedOrgId);
      setCounters(res.counters);
      setPhase('ready');
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 401
          ? 'Session expired.'
          : 'Could not load your counters. Check your connection and try again.',
      );
      setPhase('error');
    }
  }, [selectedOrgId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onAccept(orgId: string) {
    setAccepting(orgId);
    setAcceptError(null);
    try {
      await acceptInvite(orgId);
      await refresh();
    } catch (err) {
      setAcceptError(
        err instanceof ApiError && err.message
          ? err.message
          : 'Could not accept invitation. Please try again.',
      );
    } finally {
      setAccepting(null);
    }
  }

  const invited = memberships.filter((m) => m.status === 'invited');

  return (
    <section>
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Operator console</h1>
          {user && <p className="text-sm text-gray-500">{user.name} · {user.email}</p>}
        </div>
        <button onClick={logout} className="rounded border px-3 py-1.5 text-sm">
          Sign out
        </button>
      </div>

      {activeMemberships.length > 1 && (
        <label className="mt-4 block max-w-xs text-sm">
          Organization
          <select
            className="mt-1 w-full rounded border px-3 py-2"
            value={selectedOrgId ?? ''}
            onChange={(e) => selectOrg(e.target.value)}
          >
            {activeMemberships.map((m) => (
              <option key={m.organizationId} value={m.organizationId}>
                {m.organizationName ?? m.organizationId}
              </option>
            ))}
          </select>
        </label>
      )}

      {invited.length > 0 && (
        <div className="mt-4 rounded border border-amber-300 bg-amber-50 p-4">
          <h2 className="font-medium">Pending invitations</h2>
          {invited.map((m) => (
            <div key={m.organizationId} className="mt-2 flex items-center justify-between text-sm">
              <span>{m.organizationName ?? m.organizationId} ({m.role})</span>
              <button
                onClick={() => void onAccept(m.organizationId)}
                disabled={accepting === m.organizationId}
                className="rounded bg-blue-600 px-3 py-1 text-white disabled:opacity-50"
              >
                {accepting === m.organizationId ? 'Accepting…' : 'Accept'}
              </button>
            </div>
          ))}
          {acceptError && <p className="mt-2 text-sm text-red-600">{acceptError}</p>}
        </div>
      )}

      {phase === 'loading' && <p className="mt-6 text-gray-600">Loading counters…</p>}

      {phase === 'error' && (
        <div className="mt-6">
          <p className="text-red-600">{error}</p>
          <button onClick={() => void load()} className="mt-3 rounded border px-4 py-2">
            Retry
          </button>
        </div>
      )}

      {phase === 'ready' && selectedOrgId && counters.length === 0 && (
        <p className="mt-6 text-gray-600">
          No counters are assigned to you in {orgName(selectedOrgId)}.
        </p>
      )}

      {phase === 'ready' && counters.length > 0 && (
        <ul className="mt-6 grid gap-4 sm:grid-cols-2">
          {counters.map((c) => (
            <li key={c.id}>
              <Link
                to={`/operator/counters/${c.id}`}
                className="block rounded-lg border bg-white p-4 hover:border-blue-400"
              >
                <div className="flex items-center justify-between">
                  <span className="text-lg font-semibold">{c.name}</span>
                  <span
                    className={`rounded px-2 py-0.5 text-xs ${
                      c.status === 'active' ? 'bg-green-100 text-green-800' : 'bg-gray-200 text-gray-600'
                    }`}
                  >
                    {STATUS_LABEL[c.status] ?? c.status}
                  </span>
                </div>
                <p className="mt-1 text-sm text-gray-500">
                  {c.code} · {c.availability === 'busy' ? 'Busy' : c.availability === 'idle' ? 'Idle' : '—'}
                </p>
                {c.stepKeys.length > 0 && (
                  <p className="mt-1 text-xs text-gray-400">Steps: {c.stepKeys.join(', ')}</p>
                )}
              </Link>
            </li>
          ))}
        </ul>
      )}

      {phase === 'ready' && !selectedOrgId && activeMemberships.length === 0 && (
        <p className="mt-6 text-gray-600">You have no active organization memberships.</p>
      )}
    </section>
  );
}
