import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../auth/AuthContext';
import { createEvent, listEvents, type AdminEvent } from '../../lib/admin';
import { Badge, EmptyState, ErrorBox, Loading, btnPrimary, btnSecondary, inputCls, statusTone } from '../../components/admin/ui';

const STATUSES = ['', 'draft', 'active', 'archived'] as const;

/** UNQU-712 — /admin/events: list + create + status filter. */
export default function AdminEventsPage() {
  const { selectedOrgId } = useAuth();
  const [events, setEvents] = useState<AdminEvent[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [status, setStatus] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ name: '', description: '', tokenPrefix: '', activeFrom: '', activeUntil: '' });
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<unknown>(null);

  const load = () => {
    setError(null);
    listEvents(selectedOrgId!, status || undefined)
      .then((d) => setEvents(d.events))
      .catch(setError);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    setEvents(null);
    load();
  }, [selectedOrgId, status]);

  const submit = async () => {
    setBusy(true);
    setFormError(null);
    try {
      const body: Record<string, unknown> = { name: form.name.trim() };
      if (form.description.trim()) body.description = form.description.trim();
      if (form.tokenPrefix.trim()) body.tokenPrefix = form.tokenPrefix.trim();
      if (form.activeFrom) body.activeFrom = new Date(form.activeFrom).toISOString();
      if (form.activeUntil) body.activeUntil = new Date(form.activeUntil).toISOString();
      await createEvent(selectedOrgId!, body);
      setShowForm(false);
      setForm({ name: '', description: '', tokenPrefix: '', activeFrom: '', activeUntil: '' });
      load();
    } catch (e) {
      setFormError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Events</h1>
        <button className={btnPrimary} onClick={() => setShowForm((v) => !v)}>
          {showForm ? 'Close' : 'New event'}
        </button>
      </div>

      {showForm && (
        <div className="mt-4 max-w-lg rounded-lg border bg-white p-5">
          <h2 className="font-medium">Create event</h2>
          <label className="mt-3 block text-sm" htmlFor="ev-name">
            Name *
            <input id="ev-name" className={inputCls} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </label>
          <label className="mt-3 block text-sm" htmlFor="ev-desc">
            Description
            <textarea id="ev-desc" className={inputCls} rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </label>
          <div className="mt-3 grid grid-cols-3 gap-3">
            <label className="block text-sm" htmlFor="ev-prefix">
              Token prefix
              <input id="ev-prefix" className={inputCls} placeholder="TKT" value={form.tokenPrefix} onChange={(e) => setForm({ ...form, tokenPrefix: e.target.value })} />
            </label>
            <label className="block text-sm" htmlFor="ev-from">
              Active from
              <input id="ev-from" type="datetime-local" className={inputCls} value={form.activeFrom} onChange={(e) => setForm({ ...form, activeFrom: e.target.value })} />
            </label>
            <label className="block text-sm" htmlFor="ev-until">
              Active until
              <input id="ev-until" type="datetime-local" className={inputCls} value={form.activeUntil} onChange={(e) => setForm({ ...form, activeUntil: e.target.value })} />
            </label>
          </div>
          {formError != null && <p className="mt-3 text-sm text-red-600">{String((formError as { message?: string }).message ?? formError)}</p>}
          <button className={`${btnPrimary} mt-4`} disabled={busy || !form.name.trim()} onClick={submit}>
            {busy ? 'Creating…' : 'Create event'}
          </button>
        </div>
      )}

      <div className="mt-4 flex gap-2">
        {STATUSES.map((s) => (
          <button key={s || 'all'} className={btnSecondary + (status === s ? ' border-blue-500 text-blue-700' : '')} onClick={() => setStatus(s)}>
            {s || 'All'}
          </button>
        ))}
      </div>

      {error ? (
        <div className="mt-4"><ErrorBox error={error} onRetry={load} /></div>
      ) : events === null ? (
        <Loading />
      ) : events.length === 0 ? (
        <EmptyState>No events yet — create your first event.</EmptyState>
      ) : (
        <ul className="mt-4 divide-y rounded-lg border bg-white">
          {events.map((e) => (
            <li key={e.id} className="flex items-center justify-between px-4 py-3">
              <div>
                <Link className="font-medium text-blue-700 hover:underline" to={`/admin/events/${e.id}`}>
                  {e.name}
                </Link>
                <p className="text-xs text-gray-500">
                  {e.tokenPrefix}
                  {e.activeFrom ? ` · from ${new Date(e.activeFrom).toLocaleDateString()}` : ''}
                  {e.activeUntil ? ` until ${new Date(e.activeUntil).toLocaleDateString()}` : ''}
                </p>
              </div>
              <Badge tone={statusTone(e.status)}>{e.status}</Badge>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
