import { Types } from 'mongoose';
import { HttpError } from '../middleware/errorHandler.js';
import { tenantOrgFilter } from '../lib/tenantScope.js';
import type { TenantContext } from '../middleware/tenantContext.js';
import { Membership, type MembershipRole } from '../models/membership.model.js';
import {
  changeMembershipRole,
  inviteMember,
  revokeMembership,
} from './organization.service.js';

/**
 * Member-facing operations (UNQU-206). Every function takes the verified
 * `req.tenant` as its scope source — `organizationId` and `actorUserId` are
 * derived from trusted server state, never from client input.
 *
 * Child-resource authorization: a membership is only reachable through its
 * parent org — lookups always carry `{ organizationId: tenant.organizationId }`
 * (the scoped lookup IS the authorization check; cross-tenant IDs 404).
 * Write operations delegate to the transactional UNQU-203 services, which
 * re-verify the actor is an active ORG_ADMIN inside the transaction.
 */

const userObjectId = (v: Types.ObjectId | string) =>
  typeof v === 'string' ? new Types.ObjectId(v) : v;

export async function listOrgMemberships(tenant: TenantContext) {
  return Membership.find(tenantOrgFilter(tenant))
    .populate('userId', 'name email')
    .sort({ createdAt: 1 });
}

/**
 * UNQU-711 — caller's own memberships across orgs (active + invited).
 * Powers post-login org discovery: `/auth/me` previously returned only the
 * global user, leaving clients no way to learn which orgs they belong to.
 * `removed` memberships are excluded — they grant nothing.
 */
export async function listMyMemberships(userId: Types.ObjectId | string) {
  const memberships = await Membership.find({
    userId: userObjectId(userId),
    status: { $in: ['active', 'invited'] },
  })
    .populate('organizationId', 'name slug status')
    .sort({ createdAt: 1 })
    .lean();
  return memberships.map((m) => {
    const org = m.organizationId as unknown as { _id: Types.ObjectId; name: string; slug: string; status: string } | null;
    return {
      organizationId: org ? String(org._id) : String(m.organizationId),
      organizationName: org?.name ?? null,
      organizationSlug: org?.slug ?? null,
      organizationStatus: org?.status ?? null,
      role: m.role,
      status: m.status,
    };
  });
}

export async function getOrgMembership(tenant: TenantContext, userId: Types.ObjectId | string) {
  const membership = await Membership.findOne({
    ...tenantOrgFilter(tenant),
    userId: userObjectId(userId),
  }).populate('userId', 'name email');
  if (!membership) {
    throw new HttpError(404, 'MEMBERSHIP_NOT_FOUND', 'Membership not found');
  }
  return membership;
}

export async function inviteOrgMember(
  tenant: TenantContext,
  input: { userId: Types.ObjectId | string; role?: MembershipRole },
) {
  // Pre-check only shapes the response status (201 vs 200); the transactional
  // inviteMember remains the authority on create-vs-reuse.
  const existed = await Membership.exists({
    ...tenantOrgFilter(tenant),
    userId: userObjectId(input.userId),
  });
  const membership = await inviteMember({
    organizationId: tenant.organizationId,
    userId: input.userId,
    actorUserId: tenant.userId,
    role: input.role,
  });
  return { membership, created: !existed };
}

export function updateOrgMemberRole(
  tenant: TenantContext,
  userId: Types.ObjectId | string,
  newRole: MembershipRole,
) {
  return changeMembershipRole({
    organizationId: tenant.organizationId,
    userId,
    actorUserId: tenant.userId,
    newRole,
  });
}

export function removeOrgMember(tenant: TenantContext, userId: Types.ObjectId | string) {
  return revokeMembership({
    organizationId: tenant.organizationId,
    userId,
    actorUserId: tenant.userId,
  });
}
