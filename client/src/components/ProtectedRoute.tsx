import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';

/**
 * UNQU-711 — staff route guard. The backend remains the authorization
 * authority; this only controls UX flow (unauthenticated → /login).
 */
export default function ProtectedRoute() {
  const { phase, sessionExpired } = useAuth();
  const location = useLocation();

  if (phase === 'loading') {
    return <p className="mt-8 text-center text-gray-500">Loading…</p>;
  }
  if (phase === 'anonymous') {
    return <Navigate to="/login" state={{ from: location.pathname, expired: sessionExpired }} replace />;
  }
  return <Outlet />;
}
