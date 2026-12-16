import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useAuth } from '../../auth/AuthContext';
import {
  assignOperator,
  createCounter,
  listCounterAssignments,
  listEventCounters,
  listMembers,
  revokeAssignment,
  updateCounter,
  type CounterAssignment,
  type OrgMember,
} from '../../lib/admin';
import type { StaffCounter } from '../../lib/staff';
import { Badge, EmptyState, ErrorBox, Loading, btnDanger, btnPrimary, btnSecondary, inputCls, statusTone } from '../../components/admin/ui';

/** UNQU-712 — /admin/events/:eventId/counters: CRUD-lite + operator assignment. */
export default function AdminCountersPage() {
  const { eventId } = useParams<{ eventId: string }>();
  const { selectedOrgId } = useAuth();
  const [counters, setCounters] = useState<StaffCounter[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [form, setForm] = useState({ name: '', code: '', stepKeys: '', status: 'active' });
  const [busy, setBusy] = useState(false);

  const load = () => {
    setError(null);
    listEventCounters(eventId!)
      .then((d) => setCounters(d.counters))
      .catch(setError);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    setCounters(null);
    load();
  }, [eventId]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, unknown> = {
        name: form.name.trim(),
        code: form.code.trim(),
        status: form.status,
        stepKeys: form.stepKeys.split(',').map((s) => s.trim()).filter(Boolean),
      };
      if (editingId) {
        await updateCounter(editingId, body);
      } else {
        await createCounter(eventId!, body);
      }
      setShowForm(false);
      setEditingId(null);
      setForm({ name: '', code: '', stepKeys: '', status: 'active' });
      load();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (c: StaffCounter) => {
    setEditingId(c.id);
    setShowForm(true);
    setForm({ name: c.name, code: c.code, stepKeys: c.stepKeys.join(', '), status: c.status });
  };

  return (
    <section>
      <p className="text-sm text-gray-500">
        <Link className="text-blue-600 hover:underline" to={`/admin/events/${eventId}`}>← Event</Link>
      </p>
      <div className="mt-2 flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Counters</h1>
        <button
          className={btnPrimary}
          onClick={() => {
            setEditingId(null);
            setForm({ name: '', code: '', stepKeys: '', status: 'active' });
            setShowForm((v) => !v);
          }}
        >
          {showForm ? 'Close' : 'New counter'}
        </button>
      </div>

      {showForm && (
        <div className="mt-4 max-w-lg rounded-lg border bg-white p-5">
          <h2 className="font-medium">{editingId ? 'Edit counter' : 'Create counter'}</h2>
          <div className="mt-3 grid grid-cols-2 gap-3">
            <label className="text-sm" htmlFor="ct-name">Name
              <input id="ct-name" className={inputCls} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </label>
            <label className="text-sm" htmlFor="ct-code">Code
              <input id="ct-code" className={inputCls} value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} />
            </label>
          </div>
          <label className="mt-3 block text-sm" htmlFor="ct-steps">Step keys (comma-separated)
            <input id="ct-steps" className={inputCls} placeholder="registration, payment" value={form.stepKeys} onChange={(e) => setForm({ ...form, stepKeys: e.target.value })} />
          </label>
          <label className="mt-3 block text-sm" htmlFor="ct-status">Status
            <select id="ct-status" className={inputCls} value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>
              <option value="active">active</option>
              <option value="disabled">disabled</option>
            </select>
          </label>
          {error != null && <p className="mt-3 text-sm text-red-600">{String((error as { message?: string }).message ?? error)}</p>}
          <button className={`${btnPrimary} mt-4`} disabled={busy || !form.name.trim() || !form.code.trim()} onClick={submit}>
            {busy ? 'Saving…' : editingId ? 'Save' : 'Create'}
          </button>
        </div>
      )}

      {error && !showForm ? (
        <div className="mt-4"><ErrorBox error={error} onRetry={load} /></div>
      ) : counters === null ? (
        <Loading />
      ) : counters.length === 0 ? (
        <EmptyState>No counters for this event yet.</EmptyState>
      ) : (
        <ul className="mt-4 divide-y rounded-lg border bg-white">
          {counters.map((c) => (
            <li key={c.id}>
              <div className="flex items-center justify-between px-4 py-3">
                <div>
                  <button className="font-medium text-blue-700 hover:underline" onClick={() => setExpanded(expanded === c.id ? null : c.id)}>
                    {c.name} <span className="font-mono text-xs text-gray-500">({c.code})</span>
                  </button>
                  <p className="text-xs text-gray-500">
                    steps: {c.stepKeys.length ? c.stepKeys.join(', ') : '—'} · {c.availability ?? c.status}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Badge tone={statusTone(c.status)}>{c.status}</Badge>
                  <button className={btnSecondary} onClick={() => startEdit(c)}>Edit</button>
                  <button className={btnSecondary} onClick={() => setExpanded(expanded === c.id ? null : c.id)}>
                    {expanded === c.id ? 'Hide' : 'Operators'}
                  </button>
                </div>
              </div>
              {expanded === c.id && (
                <AssignmentsPanel counterId={c.id} orgId={selectedOrgId!} />
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function AssignmentsPanel({ counterId, orgId }: { counterId: string; orgId: string }) {
  const [assignments, setAssignments] = useState<CounterAssignment[] | null>(null);
  const [members, setMembers] = useState<OrgMember[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [selectedUser, setSelectedUser] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => {
    setError(null);
    Promise.all([listCounterAssignments(counterId), listMembers(orgId)])
      .then(([a, m]) => {
        setAssignments(a.assignments);
        setMembers(m.members.filter((x) => x.status === 'active' && x.role === 'OPERATOR'));
      })
      .catch(setError);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [counterId]);

  const assignedIds = new Set((assignments ?? []).filter((a) => a.status === 'active').map((a) => a.userId));
  const candidates = members.filter((m) => !assignedIds.has(m.userId) && m.user);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      load();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border-t bg-gray-50 px-4 py-3">
      {error ? (
        <ErrorBox error={error} onRetry={load} />
      ) : assignments === null ? (
        <Loading />
      ) : (
        <>
          {assignments.length === 0 ? (
            <p className="text-sm text-gray-500">No operators assigned.</p>
          ) : (
            <ul className="space-y-1 text-sm">
              {assignments.map((a) => (
                <li key={a.id} className="flex items-center justify-between">
                  <span>
                    {a.user?.name ?? a.user?.email ?? a.userId}
                    <span className="ml-2 text-xs text-gray-500">{a.status}</span>
                  </span>
                  {a.status === 'active' && (
                    <button
                      className={btnDanger}
                      disabled={busy}
                      onClick={() => void run(() => revokeAssignment(counterId, a.userId))}
                    >
                      Revoke
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {candidates.length > 0 && (
            <div className="mt-3 flex items-center gap-2">
              <select
                className="rounded border px-2 py-1.5 text-sm"
                value={selectedUser}
                onChange={(e) => setSelectedUser(e.target.value)}
                aria-label="Operator to assign"
              >
                <option value="">Select operator…</option>
                {candidates.map((m) => (
                  <option key={m.userId} value={m.userId}>
                    {m.user?.name ?? m.user?.email ?? m.userId}
                  </option>
                ))}
              </select>
              <button
                className={btnPrimary}
                disabled={busy || !selectedUser}
                onClick={() =>
                  void run(async () => {
                    await assignOperator(counterId, selectedUser);
                    setSelectedUser('');
                  })
                }
              >
                Assign
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
