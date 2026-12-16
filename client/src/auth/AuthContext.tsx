import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { acceptMembership, fetchMe, login as loginApi, type AuthUser, type MembershipInfo } from '../lib/staff';
import { ApiError } from '../lib/api';
import { getAccessToken, getSelectedOrgId, setAccessToken, setSelectedOrgId } from '../lib/auth';

export type AuthPhase = 'loading' | 'anonymous' | 'authenticated';

interface AuthState {
  phase: AuthPhase;
  user: AuthUser | null;
  memberships: MembershipInfo[];
  /** Active memberships only — what the console can actually use. */
  activeMemberships: MembershipInfo[];
  selectedOrgId: string | null;
  /** Session expired/invalidated server-side (401 on a stored token). */
  sessionExpired: boolean;
  login: (email: string, password: string) => Promise<MembershipInfo[]>;
  logout: () => void;
  refresh: () => Promise<void>;
  selectOrg: (orgId: string) => void;
  acceptInvite: (orgId: string) => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [phase, setPhase] = useState<AuthPhase>('loading');
  const [user, setUser] = useState<AuthUser | null>(null);
  const [memberships, setMemberships] = useState<MembershipInfo[]>([]);
  const [selectedOrgId, setSelectedOrgIdState] = useState<string | null>(() => getSelectedOrgId());
  const [sessionExpired, setSessionExpired] = useState(false);

  const applyMe = useCallback(async (): Promise<MembershipInfo[]> => {
    const me = await fetchMe();
    setUser(me.user);
    setMemberships(me.memberships);
    setPhase('authenticated');
    setSessionExpired(false);
    // Keep org selection valid: stored org must still be an active membership.
    setSelectedOrgIdState((prev) => {
      const active = me.memberships.filter((m) => m.status === 'active');
      if (prev && active.some((m) => m.organizationId === prev)) return prev;
      const first = active[0]?.organizationId ?? null;
      setSelectedOrgId(first);
      return first;
    });
    return me.memberships;
  }, []);

  const refresh = useCallback(async () => {
    if (!getAccessToken()) {
      setPhase('anonymous');
      return;
    }
    try {
      await applyMe();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        // Token rejected (expired/revoked) — clear and surface re-login.
        setAccessToken(null);
        setUser(null);
        setMemberships([]);
        setPhase('anonymous');
        setSessionExpired(true);
      } else {
        // Transient failure — stay in current phase; caller can retry.
        setPhase((p) => (p === 'loading' ? 'anonymous' : p));
      }
    }
  }, [applyMe]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const login = useCallback(
    async (email: string, password: string): Promise<MembershipInfo[]> => {
      const res = await loginApi(email, password);
      setAccessToken(res.accessToken);
      setSessionExpired(false);
      return applyMe();
    },
    [applyMe],
  );

  const logout = useCallback(() => {
    setAccessToken(null);
    setSelectedOrgId(null);
    setSelectedOrgIdState(null);
    setUser(null);
    setMemberships([]);
    setPhase('anonymous');
    setSessionExpired(false);
  }, []);

  const selectOrg = useCallback((orgId: string) => {
    setSelectedOrgId(orgId);
    setSelectedOrgIdState(orgId);
  }, []);

  const acceptInvite = useCallback(
    async (orgId: string) => {
      await acceptMembership(orgId);
      await applyMe();
    },
    [applyMe],
  );

  const value = useMemo<AuthState>(
    () => ({
      phase,
      user,
      memberships,
      activeMemberships: memberships.filter((m) => m.status === 'active'),
      selectedOrgId,
      sessionExpired,
      login,
      logout,
      refresh,
      selectOrg,
      acceptInvite,
    }),
    [phase, user, memberships, selectedOrgId, sessionExpired, login, logout, refresh, selectOrg, acceptInvite],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
