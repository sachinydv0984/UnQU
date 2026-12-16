import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  activateWorkflow,
  addStep,
  archiveWorkflow,
  createWorkflowVersion,
  getWorkflow,
  listEventCounters,
  publishVersion,
  removeStep,
  reorderSteps,
  updateStep,
  updateWorkflow,
  type AdminWorkflow,
  type WorkflowStep,
  type WorkflowVersion,
} from '../../lib/admin';
import { Badge, EmptyState, ErrorBox, Loading, btnDanger, btnPrimary, btnSecondary, inputCls, statusTone } from '../../components/admin/ui';
import type { StaffCounter } from '../../lib/staff';

/** UNQU-712 — /admin/workflows/:workflowId: versions, steps, lifecycle. */
export default function AdminWorkflowPage() {
  const { workflowId } = useParams<{ workflowId: string }>();
  const [workflow, setWorkflow] = useState<AdminWorkflow | null>(null);
  const [versions, setVersions] = useState<WorkflowVersion[] | null>(null);
  const [counters, setCounters] = useState<StaffCounter[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [editingName, setEditingName] = useState(false);
  const [name, setName] = useState('');

  const load = () => {
    setLoading(true);
    setError(null);
    getWorkflow(workflowId!)
      .then(async (d) => {
        setWorkflow(d.workflow);
        setVersions(d.versions);
        setName(d.workflow.name);
        try {
          const c = await listEventCounters(d.workflow.eventId);
          setCounters(c.counters);
        } catch {
          setCounters([]);
        }
      })
      .catch(setError)
      .finally(() => setLoading(false));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [workflowId]);

  const counterName = useMemo(() => {
    const m = new Map(counters.map((c) => [c.id, c.name]));
    return (id: string) => m.get(id) ?? id.slice(-6);
  }, [counters]);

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

  if (loading) return <Loading />;
  if (error && !workflow) return <ErrorBox error={error} onRetry={load} />;
  if (!workflow || !versions) return null;

  const activeVersion = versions.find((v) => v.id === workflow.activeVersionId) ?? null;

  return (
    <section>
      <p className="text-sm text-gray-500">
        <Link className="text-blue-600 hover:underline" to={`/admin/events/${workflow.eventId}/workflows`}>← Workflows</Link>
      </p>
      <div className="mt-2 flex items-center justify-between">
        {editingName ? (
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                const d = await updateWorkflow(workflowId!, name.trim());
                setWorkflow(d.workflow);
                setEditingName(false);
              }, 'Workflow renamed.');
            }}
          >
            <input className={inputCls + ' mt-0 w-64'} value={name} onChange={(e) => setName(e.target.value)} aria-label="Workflow name" />
            <button className={btnPrimary} disabled={busy || !name.trim()}>Save</button>
            <button type="button" className={btnSecondary} onClick={() => setEditingName(false)}>Cancel</button>
          </form>
        ) : (
          <h1 className="text-2xl font-semibold">
            {workflow.name}{' '}
            <button className="ml-2 align-middle text-sm text-blue-600" onClick={() => setEditingName(true)}>rename</button>
          </h1>
        )}
        <Badge tone={statusTone(workflow.status)}>{workflow.status}</Badge>
      </div>
      {notice && <p className="mt-2 text-sm text-green-700">{notice}</p>}
      {error != null && <div className="mt-3"><ErrorBox error={error} /></div>}

      <div className="mt-4 max-w-3xl rounded-lg border bg-white p-4 text-sm">
        <p>
          Active version:{' '}
          {activeVersion ? (
            <span className="font-medium">v{activeVersion.versionNumber} ({activeVersion.status})</span>
          ) : (
            <span className="text-gray-500">none</span>
          )}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          {workflow.status !== 'archived' && (
            <>
              <button
                className={btnSecondary}
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await createWorkflowVersion(workflowId!);
                  }, 'New draft version created.')
                }
              >
                New draft version
              </button>
              <button
                className={btnDanger}
                disabled={busy}
                onClick={() => run(() => archiveWorkflow(workflowId!), 'Workflow archived.')}
              >
                Archive workflow
              </button>
            </>
          )}
        </div>
        {workflow.status === 'archived' && (
          <p className="mt-2 text-xs text-gray-500">Archived workflows are terminal.</p>
        )}
      </div>

      <h2 className="mt-6 text-lg font-medium">Versions</h2>
      {versions.length === 0 ? (
        <EmptyState>No versions yet.</EmptyState>
      ) : (
        <div className="mt-3 space-y-4">
          {versions.map((v) => (
            <VersionCard
              key={v.id}
              version={v}
              isActive={v.id === workflow.activeVersionId}
              counters={counters}
              counterName={counterName}
              busy={busy}
              onAction={run}
              workflowArchived={workflow.status === 'archived'}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function VersionCard({
  version: v,
  isActive,
  counters,
  counterName,
  busy,
  onAction,
  workflowArchived,
}: {
  version: WorkflowVersion;
  isActive: boolean;
  counters: StaffCounter[];
  counterName: (id: string) => string;
  busy: boolean;
  onAction: (fn: () => Promise<unknown>, done: string) => Promise<void>;
  workflowArchived: boolean;
}) {
  const editable = v.status === 'DRAFT' && !workflowArchived;
  const [adding, setAdding] = useState(false);
  const [stepForm, setStepForm] = useState({ key: '', name: '', duration: '', enabled: true, counterIds: [] as string[] });
  const [editKey, setEditKey] = useState<string | null>(null);
  const [editForm, setEditForm] = useState({ name: '', duration: '', enabled: true, counterIds: [] as string[] });

  const sorted = [...v.steps].sort((a, b) => a.position - b.position);

  const move = (idx: number, dir: -1 | 1) => {
    const keys = sorted.map((s) => s.key);
    const j = idx + dir;
    if (j < 0 || j >= keys.length) return;
    [keys[idx], keys[j]] = [keys[j], keys[idx]];
    void onAction(() => reorderSteps(v.id, keys), 'Steps reordered.');
  };

  const submitAdd = () =>
    void onAction(async () => {
      await addStep(v.id, {
        key: stepForm.key.trim(),
        name: stepForm.name.trim(),
        estimatedDurationSec: Number(stepForm.duration),
        enabled: stepForm.enabled,
        ...(stepForm.counterIds.length ? { counterIds: stepForm.counterIds } : {}),
      });
      setAdding(false);
      setStepForm({ key: '', name: '', duration: '', enabled: true, counterIds: [] });
    }, 'Step added.');

  const submitEdit = (key: string) =>
    void onAction(async () => {
      await updateStep(v.id, key, {
        name: editForm.name.trim(),
        estimatedDurationSec: Number(editForm.duration),
        enabled: editForm.enabled,
        counterIds: editForm.counterIds,
      });
      setEditKey(null);
    }, 'Step updated.');

  return (
    <div className="rounded-lg border bg-white">
      <div className="flex items-center justify-between border-b px-4 py-3">
        <div className="flex items-center gap-2">
          <span className="font-medium">Version {v.versionNumber}</span>
          <Badge tone={statusTone(v.status)}>{v.status}</Badge>
          {isActive && <Badge tone="blue">ACTIVE</Badge>}
        </div>
        <div className="flex gap-2">
          {v.status === 'DRAFT' && !workflowArchived && (
            <>
              <button className={btnSecondary} disabled={busy} onClick={() => setAdding((x) => !x)}>
                {adding ? 'Close' : 'Add step'}
              </button>
              <button
                className={btnPrimary}
                disabled={busy}
                onClick={() => void onAction(() => publishVersion(v.id), 'Version published.')}
              >
                Publish
              </button>
            </>
          )}
          {v.status === 'PUBLISHED' && !isActive && !workflowArchived && (
            <button
              className={btnPrimary}
              disabled={busy}
              onClick={() =>
                void onAction(
                  () => activateWorkflow(v.workflowId, v.id),
                  'Version activated.',
                )
              }
            >
              Set active
            </button>
          )}
        </div>
      </div>

      {v.publishedAt && (
        <p className="px-4 pt-2 text-xs text-gray-500">Published {new Date(v.publishedAt).toLocaleString()}</p>
      )}

      {adding && (
        <StepForm
          form={stepForm}
          setForm={setStepForm}
          counters={counters}
          onSubmit={submitAdd}
          busy={busy}
          submitLabel="Add step"
        />
      )}

      {sorted.length === 0 ? (
        <p className="px-4 py-3 text-sm text-gray-500">No steps.</p>
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-left text-xs text-gray-500">
              <th className="px-4 py-2">#</th>
              <th className="px-4 py-2">Key</th>
              <th className="px-4 py-2">Name</th>
              <th className="px-4 py-2">Est. duration</th>
              <th className="px-4 py-2">Enabled</th>
              <th className="px-4 py-2">Counters</th>
              {editable && <th className="px-4 py-2" />}
            </tr>
          </thead>
          <tbody>
            {sorted.map((s, i) => (
              <StepRow
                key={s.key}
                step={s}
                index={i}
                count={sorted.length}
                editable={editable}
                busy={busy}
                counterName={counterName}
                isEditing={editKey === s.key}
                editForm={editForm}
                setEditForm={setEditForm}
                counters={counters}
                onEditStart={() => {
                  setEditKey(s.key);
                  setEditForm({
                    name: s.name,
                    duration: String(s.estimatedDurationSec),
                    enabled: s.enabled,
                    counterIds: [...s.counterIds],
                  });
                }}
                onEditCancel={() => setEditKey(null)}
                onEditSubmit={() => submitEdit(s.key)}
                onMove={(d) => move(i, d)}
                onDelete={() =>
                  void onAction(() => removeStep(v.id, s.key), 'Step removed.')
                }
              />
            ))}
          </tbody>
        </table>
      )}
      {!editable && v.status === 'DRAFT' && workflowArchived && (
        <p className="border-t px-4 py-2 text-xs text-gray-500">Workflow archived — version is read-only.</p>
      )}
      {v.status !== 'DRAFT' && (
        <p className="border-t px-4 py-2 text-xs text-gray-500">
          {v.status === 'PUBLISHED' ? 'Published versions are immutable.' : 'Archived versions are immutable.'}
        </p>
      )}
    </div>
  );
}

type StepFormState = { key: string; name: string; duration: string; enabled: boolean; counterIds: string[] };

function CounterPicker({
  counters,
  selected,
  onChange,
}: {
  counters: StaffCounter[];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  if (counters.length === 0) return null;
  return (
    <fieldset className="mt-2">
      <legend className="text-xs text-gray-500">Counters (runtime eligibility)</legend>
      <div className="mt-1 flex flex-wrap gap-3">
        {counters.map((c) => (
          <label key={c.id} className="flex items-center gap-1 text-sm">
            <input
              type="checkbox"
              checked={selected.includes(c.id)}
              onChange={(e) =>
                onChange(e.target.checked ? [...selected, c.id] : selected.filter((x) => x !== c.id))
              }
            />
            {c.name}
            {c.status !== 'active' ? ' (disabled)' : ''}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function StepForm({
  form,
  setForm,
  counters,
  onSubmit,
  busy,
  submitLabel,
}: {
  form: StepFormState;
  setForm: (f: StepFormState) => void;
  counters: StaffCounter[];
  onSubmit: () => void;
  busy: boolean;
  submitLabel: string;
}) {
  return (
    <div className="border-b bg-gray-50 px-4 py-3">
      <div className="grid grid-cols-3 gap-3">
        <label className="text-sm" htmlFor="st-key">Key
          <input id="st-key" className={inputCls} value={form.key} disabled={submitLabel !== 'Add step'} onChange={(e) => setForm({ ...form, key: e.target.value })} />
        </label>
        <label className="text-sm" htmlFor="st-name">Name
          <input id="st-name" className={inputCls} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </label>
        <label className="text-sm" htmlFor="st-dur">Est. duration (sec)
          <input id="st-dur" type="number" min={0} className={inputCls} value={form.duration} onChange={(e) => setForm({ ...form, duration: e.target.value })} />
        </label>
      </div>
      <label className="mt-2 flex items-center gap-2 text-sm">
        <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
        Enabled
      </label>
      <CounterPicker counters={counters} selected={form.counterIds} onChange={(ids) => setForm({ ...form, counterIds: ids })} />
      <button className={`${btnPrimary} mt-3`} disabled={busy || !form.key.trim() || !form.name.trim() || form.duration === ''} onClick={onSubmit}>
        {busy ? 'Saving…' : submitLabel}
      </button>
    </div>
  );
}

function StepRow({
  step: s,
  index,
  count,
  editable,
  busy,
  counters,
  counterName,
  isEditing,
  editForm,
  setEditForm,
  onEditStart,
  onEditCancel,
  onEditSubmit,
  onMove,
  onDelete,
}: {
  step: WorkflowStep;
  index: number;
  count: number;
  editable: boolean;
  busy: boolean;
  counters: StaffCounter[];
  counterName: (id: string) => string;
  isEditing: boolean;
  editForm: { name: string; duration: string; enabled: boolean; counterIds: string[] };
  setEditForm: (f: { name: string; duration: string; enabled: boolean; counterIds: string[] }) => void;
  onEditStart: () => void;
  onEditCancel: () => void;
  onEditSubmit: () => void;
  onMove: (dir: -1 | 1) => void;
  onDelete: () => void;
}) {
  if (isEditing) {
    return (
      <tr className="border-b bg-blue-50">
        <td className="px-4 py-2">{s.position}</td>
        <td className="px-4 py-2 font-mono text-xs">{s.key}</td>
        <td className="px-4 py-2" colSpan={5}>
          <div className="grid grid-cols-3 gap-2">
            <input className={inputCls} value={editForm.name} onChange={(e) => setEditForm({ ...editForm, name: e.target.value })} aria-label="Step name" />
            <input type="number" min={0} className={inputCls} value={editForm.duration} onChange={(e) => setEditForm({ ...editForm, duration: e.target.value })} aria-label="Duration seconds" />
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={editForm.enabled} onChange={(e) => setEditForm({ ...editForm, enabled: e.target.checked })} />
              Enabled
            </label>
          </div>
          <CounterPicker counters={counters} selected={editForm.counterIds} onChange={(ids) => setEditForm({ ...editForm, counterIds: ids })} />
          <div className="mt-2 flex gap-2">
            <button className={btnPrimary} disabled={busy} onClick={onEditSubmit}>Save</button>
            <button className={btnSecondary} onClick={onEditCancel}>Cancel</button>
          </div>
        </td>
      </tr>
    );
  }
  return (
    <tr className="border-b last:border-0">
      <td className="px-4 py-2 text-gray-500">{s.position}</td>
      <td className="px-4 py-2 font-mono text-xs">{s.key}</td>
      <td className="px-4 py-2">{s.name}</td>
      <td className="px-4 py-2">{s.estimatedDurationSec}s</td>
      <td className="px-4 py-2">{s.enabled ? 'yes' : 'no'}</td>
      <td className="px-4 py-2 text-xs text-gray-600">{s.counterIds.length ? s.counterIds.map(counterName).join(', ') : '—'}</td>
      {editable && (
        <td className="px-4 py-2 text-right">
          <div className="flex justify-end gap-1">
            <button className={btnSecondary} disabled={busy || index === 0} onClick={() => onMove(-1)} aria-label={`Move ${s.key} up`}>↑</button>
            <button className={btnSecondary} disabled={busy || index === count - 1} onClick={() => onMove(1)} aria-label={`Move ${s.key} down`}>↓</button>
            <button className={btnSecondary} disabled={busy} onClick={onEditStart}>Edit</button>
            <button className={btnDanger} disabled={busy} onClick={onDelete}>Delete</button>
          </div>
        </td>
      )}
    </tr>
  );
}
