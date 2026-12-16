import type { Request, Response } from 'express';
import type { Types } from 'mongoose';
import { sendSuccess } from '../lib/apiResponse.js';
import type { TenantContext } from '../middleware/tenantContext.js';
import {
  getOrgMembership,
  inviteOrgMember,
  listOrgMemberships,
  removeOrgMember,
  updateOrgMemberRole,
} from '../services/membership.service.js';
import { acceptOrgMembership } from '../services/organization.service.js';
import type { InviteMemberInput, UpdateMemberRoleInput } from '../schemas/membership.schema.js';
import type { MembershipDocument } from '../models/membership.model.js';

function memberView(m: MembershipDocument | Record<string, unknown>) {
  const doc = m as MembershipDocument & { userId?: unknown; createdAt?: Date };
  const rawUser = doc.userId;
  const populated =
    rawUser && typeof rawUser === 'object' && '_id' in (rawUser as object)
      ? (rawUser as { _id: Types.ObjectId; name?: string; email?: string })
      : undefined;
  return {
    id: String(doc._id),
    userId: populated ? String(populated._id) : String(rawUser),
    role: doc.role,
    status: doc.status,
    invitedAt: doc.invitedAt ?? null,
    createdAt: doc.createdAt,
    ...(populated ? { user: { id: String(populated._id), name: populated.name, email: populated.email } } : {}),
  };
}

function tenant(req: Request): TenantContext {
  return req.tenant!;
}

/** GET /organizations/:orgId/members — member:read (ORG_ADMIN). */
export async function listMembers(req: Request, res: Response): Promise<void> {
  const memberships = await listOrgMemberships(tenant(req));
  sendSuccess(res, { members: memberships.map(memberView) });
}

/** GET /organizations/:orgId/members/:userId — member:read. */
export async function getMember(req: Request, res: Response): Promise<void> {
  const membership = await getOrgMembership(tenant(req), req.params.userId);
  sendSuccess(res, { member: memberView(membership) });
}

/** POST /organizations/:orgId/members — member:manage (invite/reinvite). */
export async function inviteMemberCtrl(req: Request, res: Response): Promise<void> {
  const input = req.body as InviteMemberInput;
  const { membership, created } = await inviteOrgMember(tenant(req), {
    userId: input.userId,
    role: input.role,
  });
  sendSuccess(res, { member: memberView(membership) }, created ? 201 : 200);
}

/** PATCH /organizations/:orgId/members/:userId — member:manage (role change). */
export async function updateMemberRole(req: Request, res: Response): Promise<void> {
  const input = req.body as UpdateMemberRoleInput;
  const membership = await updateOrgMemberRole(tenant(req), req.params.userId, input.role);
  sendSuccess(res, { member: memberView(membership) });
}

/** DELETE /organizations/:orgId/members/:userId — member:manage (revoke). */
export async function removeMember(req: Request, res: Response): Promise<void> {
  const membership = await removeOrgMember(tenant(req), req.params.userId);
  sendSuccess(res, { member: memberView(membership) });
}

/**
 * POST /organizations/:orgId/members/accept — UNQU-711 self-accept.
 * NO tenantContext: an `invited` membership is not yet `active`, so the
 * tenant middleware would 404 before reaching this handler. Scope is the
 * caller's own userId only — accepting someone else's invite is impossible.
 */
export async function acceptMyMembership(req: Request, res: Response): Promise<void> {
  const membership = await acceptOrgMembership(
    String(req.params.orgId),
    String(req.user!.id),
  );
  sendSuccess(res, { member: memberView(membership) });
}
