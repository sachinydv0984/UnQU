/**
 * UNQU-711 / ADR-011 — staff access-token storage.
 *
 * Decision: sessionStorage, not localStorage.
 * - The JWT is a bearer credential; sessionStorage scopes it to the tab and
 *   clears on close, shrinking the persistence window vs localStorage.
 * - Both stores are JS-readable (XSS can exfiltrate either) — the real
 *   mitigations are the 15-min expiry (ADR-009), `authVersion` revocation,
 *   and HttpOnly-cookie evaluation deferred with refresh tokens.
 * - Socket.IO auth reuses the same token (`auth.token`) — one credential,
 *   one lifecycle, matching the REST `Authorization: Bearer` header.
 */

const KEY = 'unqu.staff.accessToken';
const ORG_KEY = 'unqu.staff.orgId';

export function getAccessToken(): string | null {
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function setAccessToken(token: string | null): void {
  try {
    if (token) sessionStorage.setItem(KEY, token);
    else sessionStorage.removeItem(KEY);
  } catch {
    /* storage unavailable (private mode) — session simply won't persist */
  }
}

export function getSelectedOrgId(): string | null {
  try {
    return sessionStorage.getItem(ORG_KEY);
  } catch {
    return null;
  }
}

export function setSelectedOrgId(orgId: string | null): void {
  try {
    if (orgId) sessionStorage.setItem(ORG_KEY, orgId);
    else sessionStorage.removeItem(ORG_KEY);
  } catch {
    /* ignore */
  }
}
