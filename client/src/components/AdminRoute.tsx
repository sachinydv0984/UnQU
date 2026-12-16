import { Outlet } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';

/**
 * UNQU-712 — admin route guard. Requires an ACTIVE ORG_ADMIN membership in
 * the selected org. UX-only; the backend enforces every permission.
 */
export default function AdminRoute() {
  const { phase, activeMemberships, selectedOrgId, memberships } = useAuth();

  if (phase === 'loading') {
    return <p className="mt-8 text-center text-gray-500">Loading…</p>;
  }
  const m = activeMemberships.find((x) => x.organizationId === selectedOrgId);
  if (!m || m.role !== 'ORG_ADMIN') {
    const invitedAdmin = memberships.some(
      (x) => x.status === 'invited' && x.role === 'ORG_ADMIN',
    );
    return (
      <section className="mx-auto max-w-md rounded-lg border bg-white p-6 text-center">
        <h1 className="text-xl font-semibold">Access denied</h1>
        <p className="mt-2 text-sm text-gray-600">
          {invitedAdmin
            ? 'You have a pending admin invitation — accept it from the operator console first.'
            : 'The admin console requires an Organization Admin role.'}
        </p>
      </section>
    );
  }
  return <Outlet />;
}
