import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../auth/AuthContext';
import { getOrganization, updateOrganization, type AdminOrganization } from '../../lib/admin';
import { ApiError } from '../../lib/api';
import { Badge, ErrorBox, Loading, btnPrimary, inputCls, statusTone } from '../../components/admin/ui';

/** UNQU-712 — /admin: organization overview (name, slug, status, rename). */
export default function AdminOverviewPage() {
  const { selectedOrgId } = useAuth();
  const [org, setOrg] = useState<AdminOrganization | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const load = () => {
    setLoading(true);
    setError(null);
    getOrganization(selectedOrgId!)
      .then((d) => {
        setOrg(d.organization);
        setName(d.organization?.name ?? '');
      })
      .catch(setError)
      .finally(() => setLoading(false));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [selectedOrgId]);

  const save = async () => {
    setBusy(true);
    setNotice('');
    try {
      const d = await updateOrganization(selectedOrgId!, { name: name.trim() });
      setOrg(d.organization);
      setEditing(false);
      setNotice('Organization updated.');
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <Loading />;
  if (error) return <ErrorBox error={error} onRetry={load} />;
  if (!org) return <ErrorBox error={new ApiError('ORGANIZATION_NOT_FOUND', 'Not found', 404)} />;

  return (
    <section>
      <h1 className="text-2xl font-semibold">Organization</h1>
      <div className="mt-4 max-w-xl rounded-lg border bg-white p-5">
        {editing ? (
          <div>
            <label className="block text-sm font-medium" htmlFor="org-name">
              Organization name
            </label>
            <input id="org-name" className={inputCls} value={name} onChange={(e) => setName(e.target.value)} />
            <div className="mt-3 flex gap-2">
              <button className={btnPrimary} disabled={busy || !name.trim()} onClick={save}>
                {busy ? 'Saving…' : 'Save'}
              </button>
              <button className="rounded border px-3 py-1.5 text-sm" onClick={() => setEditing(false)}>
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-start justify-between">
            <div>
              <p className="text-lg font-medium">{org.name}</p>
              <p className="text-sm text-gray-500">{org.slug}</p>
              <p className="mt-2">
                <Badge tone={statusTone(org.status)}>{org.status}</Badge>
              </p>
              {org.createdAt && (
                <p className="mt-2 text-xs text-gray-400">Created {new Date(org.createdAt).toLocaleDateString()}</p>
              )}
            </div>
            <button
              className="rounded border px-3 py-1.5 text-sm"
              onClick={() => {
                setEditing(true);
                setError(null);
                setNotice('');
              }}
            >
              Rename
            </button>
          </div>
        )}
        {notice && <p className="mt-3 text-sm text-green-700">{notice}</p>}
      </div>

      <nav className="mt-6 flex gap-4 text-sm">
        <Link className="text-blue-600 hover:underline" to="/admin/events">
          Manage events →
        </Link>
        <Link className="text-blue-600 hover:underline" to="/admin/members">
          Manage members →
        </Link>
      </nav>
    </section>
  );
}
