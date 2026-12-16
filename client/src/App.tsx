import { Route, Routes } from 'react-router-dom';
import { AuthProvider } from './auth/AuthContext';
import AppLayout from './components/layout/AppLayout';
import ProtectedRoute from './components/ProtectedRoute';
import AdminRoute from './components/AdminRoute';
import AdminLayout from './components/admin/AdminLayout';
import HomePage from './pages/HomePage';
import IssuePage from './pages/IssuePage';
import TrackPage from './pages/TrackPage';
import LoginPage from './pages/LoginPage';
import RegisterPage from './pages/RegisterPage';
import OperatorHomePage from './pages/OperatorHomePage';
import CounterWorkspacePage from './pages/CounterWorkspacePage';
import AdminOverviewPage from './pages/admin/AdminOverviewPage';
import AdminEventsPage from './pages/admin/AdminEventsPage';
import AdminEventDetailPage from './pages/admin/AdminEventDetailPage';
import AdminWorkflowsPage from './pages/admin/AdminWorkflowsPage';
import AdminWorkflowPage from './pages/admin/AdminWorkflowPage';
import AdminCountersPage from './pages/admin/AdminCountersPage';
import AdminMembersPage from './pages/admin/AdminMembersPage';
import NotFoundPage from './pages/NotFoundPage';

export default function App() {
  return (
    <AuthProvider>
      <Routes>
        <Route element={<AppLayout />}>
          <Route path="/" element={<HomePage />} />
          <Route path="/issue" element={<IssuePage />} />
          <Route path="/track" element={<TrackPage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route element={<ProtectedRoute />}>
            <Route path="/operator" element={<OperatorHomePage />} />
            <Route path="/operator/counters/:counterId" element={<CounterWorkspacePage />} />
            <Route element={<AdminRoute />}>
              <Route element={<AdminLayout />}>
                <Route path="/admin" element={<AdminOverviewPage />} />
                <Route path="/admin/events" element={<AdminEventsPage />} />
                <Route path="/admin/events/:eventId" element={<AdminEventDetailPage />} />
                <Route path="/admin/events/:eventId/workflows" element={<AdminWorkflowsPage />} />
                <Route path="/admin/events/:eventId/counters" element={<AdminCountersPage />} />
                <Route path="/admin/workflows/:workflowId" element={<AdminWorkflowPage />} />
                <Route path="/admin/members" element={<AdminMembersPage />} />
              </Route>
            </Route>
          </Route>
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Routes>
    </AuthProvider>
  );
}
