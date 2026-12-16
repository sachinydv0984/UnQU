import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  activateEvent,
  archiveEvent,
  getEvent,
  updateEvent,
  type AdminEvent,
} from '../../lib/admin';
import { Badge, ErrorBox, Loading, btnDanger, btnPrimary, btnSecondary, inputCls, statusTone } from '../../components/admin/ui';

function toDateTimeLocal(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** UNQU-712 — /admin/events/:eventId: details, edit, activate/archive. */
export default function AdminEventDetailPage() {
  const { eventId } = useParams<{ eventId: string }>();
  const [event, setEvent] = useState<AdminEvent | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({ name: '', description: '', tokenPrefix: '', activeFrom: '', activeUntil: '' });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const load = () => {
    setLoading(true);
    setError(null);
    getEvent(eventId!)
      .then((d) => {
        setEvent(d.event);
        setForm({
          name: d.event.name,
          description: d.event.description ?? '',
          tokenPrefix: d.event.tokenPrefix,
          activeFrom: toDateTimeLocal(d.event.activeFrom),
          activeUntil: toDateTimeLocal(d.event.activeUntil),
        });
      })
      .catch(setError)
      .finally(() => setLoading(false));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [eventId]);

  const run = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setNotice('');
    setError(null);
    try {
      await fn();
      setNotice(done);
      load();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const save = () => {
    const body: Record<string, unknown> = {};
    if (form.name.trim() !== event!.name) body.name = form.name.trim();
    if (form.description.trim() !== (event!.description ?? '')) body.description = form.description.trim();
    if (form.tokenPrefix.trim() !== event!.tokenPrefix) body.tokenPrefix = form.tokenPrefix.trim();
    if (form.activeFrom && form.activeFrom !== toDateTimeLocal(event!.activeFrom)) {
      body.activeFrom = new Date(form.activeFrom).toISOString();
    }
    if (form.activeUntil && form.activeUntil !== toDateTimeLocal(event!.activeUntil)) {
      body.activeUntil = new Date(form.activeUntil).toISOString();
    }
    if (Object.keys(body).length === 0) {
      setEditing(false);
      return;
    }
    void run(async () => {
      const d = await updateEvent(eventId!, body);
      setEvent(d.event);
      setEditing(false);
    }, 'Event updated.');
  };

  if (loading) return <Loading />;
  if (error && !event) return <ErrorBox error={error} onRetry={load} />;
  if (!event) return null;

  const toLocal = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—');

  return (
    <section>
      <p className="text-sm text-gray-500">
        <Link className="text-blue-600 hover:underline" to="/admin/events">← Events</Link>
      </p>
      <div className="mt-2 flex items-center justify-between">
        <h1 className="text-2xl font-semibold">{event.name}</h1>
        <Badge tone={statusTone(event.status)}>{event.status}</Badge>
      </div>
      {notice && <p className="mt-2 text-sm text-green-700">{notice}</p>}
      {error != null && <div className="mt-3"><ErrorBox error={error} /></div>}

      {editing ? (
        <div className="mt-4 max-w-lg rounded-lg border bg-white p-5">
          <label className="block text-sm" htmlFor="ed-name">Name
            <input id="ed-name" className={inputCls} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </label>
          <label className="mt-3 block text-sm" htmlFor="ed-desc">Description
            <textarea id="ed-desc" className={inputCls} rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </label>
          <div className="mt-3 grid grid-cols-3 gap-3">
            <label className="block text-sm" htmlFor="ed-prefix">Token prefix
              <input id="ed-prefix" className={inputCls} value={form.tokenPrefix} onChange={(e) => setForm({ ...form, tokenPrefix: e.target.value })} />
            </label>
            <label className="block text-sm" htmlFor="ed-from">Active from
              <input id="ed-from" type="datetime-local" className={inputCls} value={form.activeFrom} onChange={(e) => setForm({ ...form, activeFrom: e.target.value })} />
            </label>
            <label className="block text-sm" htmlFor="ed-until">Active until
              <input id="ed-until" type="datetime-local" className={inputCls} value={form.activeUntil} onChange={(e) => setForm({ ...form, activeUntil: e.target.value })} />
            </label>
          </div>
          <div className="mt-4 flex gap-2">
            <button className={btnPrimary} disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</button>
            <button className={btnSecondary} onClick={() => setEditing(false)}>Cancel</button>
          </div>
        </div>
      ) : (
        <div className="mt-4 max-w-xl rounded-lg border bg-white p-5 text-sm">
          <dl className="grid grid-cols-2 gap-y-2">
            <dt className="text-gray-500">Token prefix</dt><dd>{event.tokenPrefix}</dd>
            <dt className="text-gray-500">Active window</dt>
            <dd>{toLocal(event.activeFrom)} → {toLocal(event.activeUntil)}</dd>
            {event.description && (<><dt className="text-gray-500">Description</dt><dd>{event.description}</dd></>)}
          </dl>
          <div className="mt-4 flex flex-wrap gap-2">
            <button className={btnSecondary} onClick={() => { setEditing(true); setError(null); setNotice(''); }}>Edit</button>
            {event.status === 'draft' && (
              <button className={btnPrimary} disabled={busy} onClick={() => run(() => activateEvent(eventId!), 'Event activated.')}>Activate</button>
            )}
            {event.status !== 'archived' && (
              <button className={btnDanger} disabled={busy} onClick={() => run(() => archiveEvent(eventId!), 'Event archived.')}>
                Archive
              </button>
            )}
          </div>
          {event.status === 'archived' && (
            <p className="mt-3 text-xs text-gray-500">Archived events are terminal — no further transitions.</p>
          )}
        </div>
      )}

      <nav className="mt-6 flex gap-4 text-sm">
        <Link className="text-blue-600 hover:underline" to={`/admin/events/${event.id}/workflows`}>Workflows →</Link>
        <Link className="text-blue-600 hover:underline" to={`/admin/events/${event.id}/counters`}>Counters →</Link>
      </nav>
    </section>
  );
}
