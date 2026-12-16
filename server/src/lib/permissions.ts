import type { MembershipRole } from '../models/membership.model.js';

/**
 * RBAC permission catalog (UNQU-205). Permissions are org-scoped capabilities
 * derived from PRODUCT_REQUIREMENTS — a permission only has meaning inside a
 * verified tenant context (`req.tenant`). There are no global permissions:
 * an ORG_ADMIN of org A has no rights in org B.
 */
export const PERMISSIONS = [
  'org:read',
  'org:manage',
  'member:read',
  'member:manage',
  'event:read',
  'event:manage',
  'workflow:read',
  'workflow:manage',
  'counter:read',
  'counter:manage',
  'assignment:manage',
  'queue:read',
  'queue:operate',
  'ticket:read',
  'analytics:read',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/**
 * Role → permission map. ORG_ADMIN holds every catalog permission;
 * OPERATOR holds only counter-operation capabilities. Object-level
 * restrictions (e.g. operator↔counter assignment) are enforced by the
 * relevant services/middleware in later tasks — this map is the ceiling,
 * never the floor.
 */
export const ROLE_PERMISSIONS: Record<MembershipRole, readonly Permission[]> = {
  ORG_ADMIN: PERMISSIONS,
  OPERATOR: [
    'org:read',
    'counter:read',
    'queue:read',
    'queue:operate',
    'ticket:read',
  ],
};

/** Default-deny: unknown roles/permissions resolve to false. */
export function hasPermission(role: MembershipRole | string | undefined, permission: Permission | string): boolean {
  if (!role || !(role in ROLE_PERMISSIONS)) return false;
  return (ROLE_PERMISSIONS[role as MembershipRole] as readonly string[]).includes(permission);
}
