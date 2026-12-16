import { useEffect, useState } from 'react';
import { useAuth } from '../../auth/AuthContext';
import { inviteMember, listMembers, removeMember, updateMemberRole, type OrgMember } from '../../lib/admin';
import { Badge, EmptyState, ErrorBox, Loading, btnDanger, btnPrimary, inputCls, statusTone } from '../../components/admin/ui';

/** UNQU-712 — /admin/members: list, invite, role change, remove. */
export default function AdminMembersPage() {
  const { selectedOrgId, user } = useAuth();
  const [members, setMembers] = useState<OrgMember[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [showForm, setShowForm] = useState(false);
  const [userId, setUserId] = useState('');
  const [role, setRole] = useState('OPERATOR');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const load = () => {
    setError(null);
    listMembers(selectedOrgId!)
      .then((d) => setMembers(d.members))
      .catch(setError);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [selectedOrgId]);

  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setError(null);
    setNotice('');
    try {
      await fn();
      if (done) setNotice(done);
      load();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const invite = () =>
    run(async () => {
      await inviteMember(selectedOrgId!, userId.trim(), role);
      setShowForm(false);
      setUserId('');
    }, 'Invitation sent.');

  return (
    <section>
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Members</h1>
        <button className={btnPrimary} onClick={() => setShowForm((v) => !v)}>
          {showForm ? 'Close' : 'Invite member'}
        </button>
      </div>
      {notice && <p className="mt-2 text-sm text-green-700">{notice}</p>}

      {showForm && (
        <div className="mt-4 flex max-w-md items-end gap-2 rounded-lg border bg-white p-4">
          <label className="flex-1 text-sm" htmlFor="mb-uid">
            User ID
            <input id="mb-uid" className={inputCls} placeholder="Mongo ObjectId" value={userId} onChange={(e) => setUserId(e.target.value)} />
          </label>
          <label className="text-sm" htmlFor="mb-role">
            Role
            <select id="mb-role" className={inputCls} value={role} onChange={(e) => setRole(e.target.value)}>
              <option value="OPERATOR">OPERATOR</option>
              <option value="ORG_ADMIN">ORG_ADMIN</option>
            </select>
          </label>
          <button className={btnPrimary} disabled={busy || !userId.trim()} onClick={invite}>
            {busy ? 'Sending…' : 'Invite'}
          </button>
        </div>
      )}
      {error != null && <div className="mt-4"><ErrorBox error={error} onRetry={load} /></div>}

      {members === null ? (
        <Loading />
      ) : members.length === 0 ? (
        <EmptyState>No members.</EmptyState>
      ) : (
        <table className="mt-4 w-full rounded-lg border bg-white text-sm">
          <thead>
            <tr className="border-b text-left text-xs text-gray-500">
              <th className="px-4 py-2">User</th>
              <th className="px-4 py-2">Role</th>
              <th className="px-4 py-2">Status</th>
              <th className="px-4 py-2" />
            </tr>
          </thead>
          <tbody>
            {members.map((m) => {
              const isSelf = m.userId === user?.id || m.user?.id === user?.id;
              return (
                <tr key={m.id} className="border-b last:border-0">
                  <td className="px-4 py-2">
                    {m.user?.name ?? '—'}
                    <span className="ml-2 text-xs text-gray-500">{m.user?.email ?? m.userId}</span>
                    {isSelf && <span className="ml-2 text-xs text-gray-400">(you)</span>}
                  </td>
                  <td className="px-4 py-2">
                    {m.status === 'active' && !isSelf ? (
                      <select
                        className="rounded border px-2 py-1 text-xs"
                        value={m.role}
                        disabled={busy}
                        onChange={(e) =>
                          void run(() => updateMemberRole(selectedOrgId!, m.userId, e.target.value), 'Role updated.')
                        }
                        aria-label={`Role for ${m.user?.email ?? m.userId}`}
                      >
                        <option value="OPERATOR">OPERATOR</option>
                        <option value="ORG_ADMIN">ORG_ADMIN</option>
                      </select>
                    ) : (
                      m.role
                    )}
                  </td>
                  <td className="px-4 py-2"><Badge tone={statusTone(m.status)}>{m.status}</Badge></td>
                  <td className="px-4 py-2 text-right">
                    {m.status !== 'removed' && !isSelf && (
                      <button
                        className={btnDanger}
                        disabled={busy}
                        onClick={() => void run(() => removeMember(selectedOrgId!, m.userId), 'Member removed.')}
                      >
                        Remove
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <p className="mt-3 text-xs text-gray-500">
        Invited members appear with status “invited” until they accept via the operator console.
        Removing the last active admin is rejected by the backend (409 LAST_ADMIN).
      </p>
    </section>
  );
}
