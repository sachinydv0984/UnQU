import { NavLink, Outlet } from 'react-router-dom';
import { useAuth } from '../../auth/AuthContext';

const NAV = [
  { to: '/admin', label: 'Overview', end: true },
  { to: '/admin/events', label: 'Events' },
  { to: '/admin/members', label: 'Members' },
];

/** UNQU-712 — admin console shell: sidebar nav + org/user context. */
export default function AdminLayout() {
  const { user, memberships, selectedOrgId, logout } = useAuth();
  const orgName = memberships.find((m) => m.organizationId === selectedOrgId)?.organizationName;

  return (
    <div className="flex min-h-[70vh] gap-6">
      <aside className="w-44 shrink-0">
        <nav className="space-y-1">
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              end={n.end}
              className={({ isActive }) =>
                `block rounded px-3 py-2 text-sm ${isActive ? 'bg-blue-50 font-medium text-blue-700' : 'text-gray-600 hover:bg-gray-100'}`
              }
            >
              {n.label}
            </NavLink>
          ))}
        </nav>
        <div className="mt-6 border-t pt-4 text-xs text-gray-500">
          <p className="font-medium text-gray-700">{orgName ?? 'Organization'}</p>
          <p className="mt-1 truncate">{user?.name}</p>
          <button onClick={logout} className="mt-2 text-blue-600 hover:underline">
            Sign out
          </button>
        </div>
      </aside>
      <div className="min-w-0 flex-1">
        <Outlet />
      </div>
    </div>
  );
}
