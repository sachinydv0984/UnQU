import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { createEventWorkflow, listEventWorkflows, type AdminWorkflow } from '../../lib/admin';
import { Badge, EmptyState, ErrorBox, Loading, btnPrimary, inputCls, statusTone } from '../../components/admin/ui';

/** UNQU-712 — /admin/events/:eventId/workflows: list + create workflow. */
export default function AdminWorkflowsPage() {
  const { eventId } = useParams<{ eventId: string }>();
  const [workflows, setWorkflows] = useState<AdminWorkflow[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => {
    setError(null);
    listEventWorkflows(eventId!)
      .then((d) => setWorkflows(d.workflows))
      .catch(setError);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    setWorkflows(null);
    load();
  }, [eventId]);

  const submit = async () => {
    setBusy(true);
    try {
      await createEventWorkflow(eventId!, name.trim());
      setShowForm(false);
      setName('');
      load();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <p className="text-sm text-gray-500">
        <Link className="text-blue-600 hover:underline" to={`/admin/events/${eventId}`}>← Event</Link>
      </p>
      <div className="mt-2 flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Workflows</h1>
        <button className={btnPrimary} onClick={() => setShowForm((v) => !v)}>
          {showForm ? 'Close' : 'New workflow'}
        </button>
      </div>

      {showForm && (
        <div className="mt-4 flex max-w-md items-end gap-2 rounded-lg border bg-white p-4">
          <label className="flex-1 text-sm" htmlFor="wf-name">
            Workflow name
            <input id="wf-name" className={inputCls} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <button className={btnPrimary} disabled={busy || !name.trim()} onClick={submit}>
            {busy ? 'Creating…' : 'Create'}
          </button>
        </div>
      )}

      {error ? (
        <div className="mt-4"><ErrorBox error={error} onRetry={load} /></div>
      ) : workflows === null ? (
        <Loading />
      ) : workflows.length === 0 ? (
        <EmptyState>No workflows for this event yet.</EmptyState>
      ) : (
        <ul className="mt-4 divide-y rounded-lg border bg-white">
          {workflows.map((w) => (
            <li key={w.id} className="flex items-center justify-between px-4 py-3">
              <div>
                <Link className="font-medium text-blue-700 hover:underline" to={`/admin/workflows/${w.id}`}>
                  {w.name}
                </Link>
                <p className="text-xs text-gray-500">
                  {w.activeVersionId ? 'has active version' : 'no active version'}
                </p>
              </div>
              <Badge tone={statusTone(w.status)}>{w.status}</Badge>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
