import mongoose, { type ClientSession, type Types } from 'mongoose';
import { HttpError } from '../middleware/errorHandler.js';
import { Membership, type MembershipRole } from '../models/membership.model.js';
import { Organization } from '../models/organization.model.js';
import { User } from '../models/user.model.js';

export interface CreateOrganizationInput {
  /** Trusted server-side user id (populated by auth in UNQU-204+). Never client-supplied. */
  userId: Types.ObjectId | string;
  name: string;
  slug: string;
  settings?: Record<string, unknown>;
}

function isDuplicateKey(err: unknown): err is mongoose.mongo.MongoServerError {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: number }).code === 11000
  );
}

function mapWriteError(err: unknown): never {
  if (isDuplicateKey(err)) {
    const keyValue = (err as { keyValue?: Record<string, unknown> }).keyValue ?? {};
    if ('slug' in keyValue) {
      throw new HttpError(409, 'ORGANIZATION_SLUG_TAKEN', 'Organization slug is already in use');
    }
    if ('userId' in keyValue) {
      throw new HttpError(409, 'MEMBERSHIP_EXISTS', 'Membership already exists for this user and organization');
    }
    throw new HttpError(409, 'DUPLICATE_KEY', 'Duplicate key violation');
  }
  throw err;
}

/**
 * Session-scoped variant of `createOrganizationWithAdmin` — performs the same
 * atomic org + ORG_ADMIN membership creation inside a caller-provided session
 * so it can participate in a larger transaction (e.g. registration bootstrap
 * in UNQU-204). The caller owns the session and transaction lifecycle.
 */
export async function createOrganizationWithAdminInSession(
  input: CreateOrganizationInput,
  session: ClientSession,
) {
  const userExists = await User.exists({ _id: input.userId, status: 'active' }).session(session);
  if (!userExists) {
    throw new HttpError(404, 'USER_NOT_FOUND', 'User not found or not active');
  }

  const [organization] = await Organization.create(
    [{ name: input.name, slug: input.slug, settings: input.settings }],
    { session },
  );

  const [membership] = await Membership.create(
    [
      {
        userId: input.userId,
        organizationId: organization._id,
        role: 'ORG_ADMIN',
        status: 'active',
        invitedBy: input.userId,
        invitedAt: new Date(),
      },
    ],
    { session },
  );

  return { organization, membership };
}

/**
 * Creates an Organization and its initial ORG_ADMIN membership atomically.
 * Both records commit or neither does — requires a MongoDB replica set.
 */
export async function createOrganizationWithAdmin(input: CreateOrganizationInput) {
  const session = await mongoose.startSession();
  try {
    const result = await session.withTransaction(async () =>
      createOrganizationWithAdminInSession(input, session),
    );
    return result;
  } catch (err) {
    mapWriteError(err);
  } finally {
    await session.endSession();
  }
}

/**
 * Updates mutable organization fields (name, settings). `organizationId`
 * must come from verified tenant context; the slug is immutable and is not
 * part of this contract. Authorization (org:manage) is enforced by the
 * route's permission middleware — this service trusts its caller's scope.
 */
export async function updateOrganizationDetails(
  organizationId: Types.ObjectId | string,
  input: { name?: string; settings?: Record<string, unknown> },
) {
  const $set: Record<string, unknown> = {};
  if (input.name !== undefined) $set.name = input.name;
  if (input.settings !== undefined) $set.settings = input.settings;

  // status:'active' closes the TOCTOU window between tenantContext's org
  // check and this write — a suspended org cannot be modified.
  const organization = await Organization.findOneAndUpdate(
    { _id: organizationId, status: 'active' },
    { $set },
    { new: true, runValidators: true },
  );
  if (!organization) {
    throw new HttpError(404, 'ORGANIZATION_NOT_FOUND', 'Organization not found');
  }
  return organization;
}

interface AdminOpInput {
  organizationId: Types.ObjectId | string;
  /** Target member's user id. */
  userId: Types.ObjectId | string;
  /** Actor performing the operation — must be an active ORG_ADMIN of the org. */
  actorUserId: Types.ObjectId | string;
}

/** Verifies actor is an active ORG_ADMIN and bumps the org admin-ops guard. */
async function assertActiveOrgAdmin(
  organizationId: Types.ObjectId | string,
  actorUserId: Types.ObjectId | string,
  session: ClientSession,
): Promise<void> {
  const bumped = await Organization.updateOne(
    { _id: organizationId },
    { $inc: { adminOpsVersion: 1 } },
    { session },
  );
  if (bumped.matchedCount === 0) {
    throw new HttpError(404, 'ORGANIZATION_NOT_FOUND', 'Organization not found');
  }

  const organization = await Organization.findById(organizationId).session(session);
  if (organization?.status !== 'active') {
    throw new HttpError(403, 'ORGANIZATION_SUSPENDED', 'Organization is not active');
  }

  const actorMembership = await Membership.findOne({
    organizationId,
    userId: actorUserId,
    role: 'ORG_ADMIN',
    status: 'active',
  }).session(session);
  if (!actorMembership) {
    throw new HttpError(403, 'FORBIDDEN', 'Actor is not an active organization admin');
  }
}

async function countOtherActiveAdmins(
  organizationId: Types.ObjectId | string,
  excludeUserId: Types.ObjectId | string,
  session: ClientSession,
): Promise<number> {
  return Membership.countDocuments(
    {
      organizationId,
      role: 'ORG_ADMIN',
      status: 'active',
      userId: { $ne: excludeUserId },
    },
    { session },
  );
}

async function findActiveMembership(
  organizationId: Types.ObjectId | string,
  userId: Types.ObjectId | string,
  session: ClientSession,
) {
  const membership = await Membership.findOne({ organizationId, userId }).session(session);
  if (!membership || membership.status === 'removed') {
    throw new HttpError(404, 'MEMBERSHIP_NOT_FOUND', 'Active membership not found');
  }
  return membership;
}

/**
 * Changes a member's org role. The last active ORG_ADMIN cannot be demoted.
 */
export async function changeMembershipRole(
  input: AdminOpInput & { newRole: MembershipRole },
) {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      await assertActiveOrgAdmin(input.organizationId, input.actorUserId, session);
      const membership = await findActiveMembership(input.organizationId, input.userId, session);

      const demotingLastAdmin =
        membership.role === 'ORG_ADMIN' &&
        membership.status === 'active' &&
        input.newRole !== 'ORG_ADMIN';
      if (demotingLastAdmin) {
        const others = await countOtherActiveAdmins(input.organizationId, input.userId, session);
        if (others === 0) {
          throw new HttpError(409, 'LAST_ADMIN', 'Cannot demote the last active organization admin');
        }
      }

      membership.role = input.newRole;
      await membership.save({ session });
      return membership;
    });
  } finally {
    await session.endSession();
  }
}

/**
 * Removes a member's access (status → removed). The last active ORG_ADMIN
 * cannot be removed. Removal denies access on next authorization check.
 */
export async function revokeMembership(input: AdminOpInput) {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      await assertActiveOrgAdmin(input.organizationId, input.actorUserId, session);
      const membership = await findActiveMembership(input.organizationId, input.userId, session);

      if (membership.role === 'ORG_ADMIN' && membership.status === 'active') {
        const others = await countOtherActiveAdmins(input.organizationId, input.userId, session);
        if (others === 0) {
          throw new HttpError(409, 'LAST_ADMIN', 'Cannot remove the last active organization admin');
        }
      }

      membership.status = 'removed';
      await membership.save({ session });
      return membership;
    });
  } finally {
    await session.endSession();
  }
}

/**
 * Invites a member or reinvites a removed one — always reuses the existing
 * membership record (unique userId+organizationId), never duplicates it.
 * New/inactive records are created/returned with status `invited`.
 */
export async function inviteMember(
  input: AdminOpInput & { role?: MembershipRole },
) {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      await assertActiveOrgAdmin(input.organizationId, input.actorUserId, session);

      const userExists = await User.exists({ _id: input.userId }).session(session);
      if (!userExists) {
        throw new HttpError(404, 'USER_NOT_FOUND', 'User not found');
      }

      const existing = await Membership.findOne({
        organizationId: input.organizationId,
        userId: input.userId,
      }).session(session);

      if (existing && existing.status !== 'removed') {
        return existing; // idempotent: already invited or active
      }

      if (existing) {
        existing.status = 'invited';
        existing.role = input.role ?? existing.role;
        existing.invitedBy = input.actorUserId as Types.ObjectId;
        existing.invitedAt = new Date();
        await existing.save({ session });
        return existing;
      }

      const [created] = await Membership.create(
        [
          {
            userId: input.userId,
            organizationId: input.organizationId,
            role: input.role ?? 'OPERATOR',
            status: 'invited',
            invitedBy: input.actorUserId,
            invitedAt: new Date(),
          },
        ],
        { session },
      );
      return created;
    });
  } catch (err) {
    mapWriteError(err);
  } finally {
    await session.endSession();
  }
}

/**
 * UNQU-711 — self-service invite acceptance. The ONLY path that moves a
 * membership from `invited` → `active`: the authenticated user accepts their
 * own invitation. Scope is `{organizationId, userId: caller}` — a membership
 * record for anyone else is invisible (uniform 404, no enumeration).
 * Suspended/inactive orgs cannot be joined. Idempotent for already-active.
 */
export async function acceptOrgMembership(
  organizationId: Types.ObjectId | string,
  userId: Types.ObjectId | string,
) {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      const org = await Organization.findOne({
        _id: organizationId,
        status: 'active',
      }).session(session).select('_id');
      if (!org) {
        throw new HttpError(404, 'ORGANIZATION_NOT_FOUND', 'Organization not found');
      }
      const membership = await Membership.findOne({
        organizationId,
        userId,
        status: { $in: ['invited', 'active'] },
      }).session(session);
      if (!membership) {
        throw new HttpError(404, 'MEMBERSHIP_NOT_FOUND', 'Membership not found');
      }
      if (membership.status === 'invited') {
        membership.status = 'active';
        await membership.save({ session });
      }
      return membership;
    });
  } finally {
    await session.endSession();
  }
}
