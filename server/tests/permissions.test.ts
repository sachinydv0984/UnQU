import { describe, expect, it } from 'vitest';
import { hasPermission, PERMISSIONS, ROLE_PERMISSIONS } from '../src/lib/permissions.js';

describe('RBAC permission matrix', () => {
  it('ORG_ADMIN holds every catalog permission', () => {
    for (const perm of PERMISSIONS) {
      expect(hasPermission('ORG_ADMIN', perm)).toBe(true);
    }
    expect(ROLE_PERMISSIONS.ORG_ADMIN).toHaveLength(PERMISSIONS.length);
  });

  it('OPERATOR holds only counter-operation permissions', () => {
    const expected = ['org:read', 'counter:read', 'queue:read', 'queue:operate', 'ticket:read'];
    expect([...ROLE_PERMISSIONS.OPERATOR].sort()).toEqual(expected.sort());
  });

  it('OPERATOR is denied administrative permissions', () => {
    for (const perm of ['org:manage', 'member:manage', 'event:manage', 'workflow:manage', 'counter:manage', 'assignment:manage', 'analytics:read'] as const) {
      expect(hasPermission('OPERATOR', perm)).toBe(false);
    }
  });

  it('default-denies unknown roles and undefined permissions', () => {
    expect(hasPermission('SUPER_ADMIN', 'org:manage')).toBe(false);
    expect(hasPermission(undefined, 'org:read')).toBe(false);
    expect(hasPermission('ORG_ADMIN', 'root:all')).toBe(false);
    expect(hasPermission('ORG_ADMIN', '')).toBe(false);
  });

  it('ORG_ADMIN role grants nothing globally — permissions are org-scoped by construction', () => {
    // The map contains no global permissions; scope comes from req.tenant.
    expect(PERMISSIONS.every((p) => p.includes(':'))).toBe(true);
  });

  it('exhaustive matrix: every catalog permission has an explicit role verdict', () => {
    // ORG_ADMIN: every permission allowed. OPERATOR: only the operational set.
    const operatorAllowed = new Set(['org:read', 'counter:read', 'queue:read', 'queue:operate', 'ticket:read']);
    for (const perm of PERMISSIONS) {
      expect(hasPermission('ORG_ADMIN', perm), `ORG_ADMIN ${perm}`).toBe(true);
      expect(hasPermission('OPERATOR', perm), `OPERATOR ${perm}`).toBe(operatorAllowed.has(perm));
    }
    // Every non-operator permission is explicitly denied for OPERATOR.
    const denied = PERMISSIONS.filter((p) => !operatorAllowed.has(p));
    expect(denied.length).toBe(PERMISSIONS.length - operatorAllowed.size);
    for (const perm of denied) {
      expect(hasPermission('OPERATOR', perm)).toBe(false);
    }
  });

  it('no wildcard, inheritance, or group semantics exist', () => {
    // '*' and prefix tricks must not grant anything.
    expect(hasPermission('ORG_ADMIN', '*')).toBe(false);
    expect(hasPermission('ORG_ADMIN', 'org:*')).toBe(false);
    expect(hasPermission('OPERATOR', 'queue:*')).toBe(false);
    expect(hasPermission('ORG_ADMIN', 'admin')).toBe(false);
    // Case sensitivity: permissions are exact identifiers.
    expect(hasPermission('ORG_ADMIN', 'ORG:READ')).toBe(false);
    expect(hasPermission('org_admin', 'org:read')).toBe(false);
  });
});
