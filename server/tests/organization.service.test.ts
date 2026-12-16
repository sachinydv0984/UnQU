import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import {
  changeMembershipRole,
  createOrganizationWithAdmin,
  inviteMember,
  revokeMembership,
} from '../src/services/organization.service.js';
import { Membership } from '../src/models/membership.model.js';
import { Organization } from '../src/models/organization.model.js';
import { User } from '../src/models/user.model.js';
import { hashPassword } from '../src/lib/password.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let seq = 0;
async function makeUser(status: 'active' | 'suspended' = 'active') {
  seq += 1;
  return User.create({
    name: `User ${seq}`,
    email: `user${seq}@example.com`,
    passwordHash: hashPassword('password-123'),
    status,
  });
}

async function bootstrap(user: InstanceType<typeof User>, slug: string) {
  return createOrganizationWithAdmin({ userId: user._id, name: 'Org', slug });
}

/** Creates an org with `admin` as ORG_ADMIN plus extra members made active. */
async function orgWithMembers(
  admin: InstanceType<typeof User>,
  extras: Array<{ user: InstanceType<typeof User>; role: 'ORG_ADMIN' | 'OPERATOR' }>,
  slug: string,
) {
  const { organization } = await bootstrap(admin, slug);
  for (const { user, role } of extras) {
    await Membership.create({
      userId: user._id,
      organizationId: organization._id,
      role,
      status: 'active',
    });
  }
  return organization;
}

describe('organization.service (transactions on in-memory replica set)', () => {
  beforeAll(connectTestDb);
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  describe('createOrganizationWithAdmin', () => {
    it('creates organization + initial ORG_ADMIN membership atomically', async () => {
      const user = await makeUser();
      const { organization, membership } = await bootstrap(user, 'first-org');

      expect(organization.slug).toBe('first-org');
      expect(organization.status).toBe('active');
      expect(membership.role).toBe('ORG_ADMIN');
      expect(membership.status).toBe('active');
      expect(membership.organizationId.equals(organization._id)).toBe(true);
      expect(membership.userId.equals(user._id)).toBe(true);
      expect(await Organization.countDocuments()).toBe(1);
      expect(await Membership.countDocuments()).toBe(1);
    });

    it('rolls back organization when membership creation fails', async () => {
      const user = await makeUser();
      vi.spyOn(Membership, 'create').mockRejectedValueOnce(new Error('forced membership failure'));

      await expect(bootstrap(user, 'rollback-org')).rejects.toThrow('forced membership failure');
      vi.restoreAllMocks();

      expect(await Organization.countDocuments()).toBe(0);
      expect(await Membership.countDocuments()).toBe(0);
    });

    it('fails without persisting anything when user does not exist', async () => {
      await expect(
        createOrganizationWithAdmin({
          userId: new Types.ObjectId(),
          name: 'Ghost Org',
          slug: 'ghost-org',
        }),
      ).rejects.toMatchObject({ code: 'USER_NOT_FOUND' });
      expect(await Organization.countDocuments()).toBe(0);
    });

    it('rejects suspended users', async () => {
      const user = await makeUser('suspended');
      await expect(bootstrap(user, 'suspended-user-org')).rejects.toMatchObject({
        code: 'USER_NOT_FOUND',
      });
    });

    it('maps duplicate slug to 409 ORGANIZATION_SLUG_TAKEN', async () => {
      const u1 = await makeUser();
      const u2 = await makeUser();
      await bootstrap(u1, 'taken-slug');
      await expect(bootstrap(u2, 'taken-slug')).rejects.toMatchObject({
        statusCode: 409,
        code: 'ORGANIZATION_SLUG_TAKEN',
      });
    });

    it('concurrent same-slug creation yields exactly one organization', async () => {
      const u1 = await makeUser();
      const u2 = await makeUser();
      const results = await Promise.allSettled([bootstrap(u1, 'race-slug'), bootstrap(u2, 'race-slug')]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await Organization.countDocuments()).toBe(1);
      expect(await Membership.countDocuments()).toBe(1);
    });
  });

  describe('admin invariants', () => {
    it('prevents removing the last active ORG_ADMIN', async () => {
      const admin = await makeUser();
      const org = await bootstrap(admin, 'solo-admin');

      await expect(
        revokeMembership({
          organizationId: org.organization._id,
          userId: admin._id,
          actorUserId: admin._id,
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'LAST_ADMIN' });

      const m = await Membership.findOne({ organizationId: org.organization._id });
      expect(m?.status).toBe('active');
    });

    it('prevents demoting the last active ORG_ADMIN', async () => {
      const admin = await makeUser();
      const { organization } = await bootstrap(admin, 'demote-org');

      await expect(
        changeMembershipRole({
          organizationId: organization._id,
          userId: admin._id,
          newRole: 'OPERATOR',
          actorUserId: admin._id,
        }),
      ).rejects.toMatchObject({ code: 'LAST_ADMIN' });
    });

    it('allows removal when another active admin remains', async () => {
      const a = await makeUser();
      const b = await makeUser();
      const org = await orgWithMembers(a, [{ user: b, role: 'ORG_ADMIN' }], 'two-admins');

      const result = await revokeMembership({
        organizationId: org._id,
        userId: a._id,
        actorUserId: b._id,
      });
      expect(result.status).toBe('removed');
    });

    it('rejects non-admin actors', async () => {
      const a = await makeUser();
      const op = await makeUser();
      const org = await orgWithMembers(a, [{ user: op, role: 'OPERATOR' }], 'actor-check');

      await expect(
        revokeMembership({
          organizationId: org._id,
          userId: op._id,
          actorUserId: op._id,
        }),
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('rejects admin ops on suspended organizations', async () => {
      const a = await makeUser();
      const { organization } = await bootstrap(a, 'suspended-org');
      await Organization.updateOne({ _id: organization._id }, { $set: { status: 'suspended' } });

      await expect(
        revokeMembership({
          organizationId: organization._id,
          userId: a._id,
          actorUserId: a._id,
        }),
      ).rejects.toMatchObject({ statusCode: 403, code: 'ORGANIZATION_SUSPENDED' });
    });

    it('concurrent last-admin removals cannot orphan the organization', async () => {
      const a = await makeUser();
      const b = await makeUser();
      const org = await orgWithMembers(a, [{ user: b, role: 'ORG_ADMIN' }], 'race-admins');

      const results = await Promise.allSettled([
        revokeMembership({ organizationId: org._id, userId: a._id, actorUserId: a._id }),
        revokeMembership({ organizationId: org._id, userId: b._id, actorUserId: b._id }),
      ]);

      const succeeded = results.filter((r) => r.status === 'fulfilled');
      const failed = results.filter((r) => r.status === 'rejected');
      expect(succeeded).toHaveLength(1);
      expect(failed).toHaveLength(1);
      expect((failed[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'LAST_ADMIN' });

      const activeAdmins = await Membership.countDocuments({
        organizationId: org._id,
        role: 'ORG_ADMIN',
        status: 'active',
      });
      expect(activeAdmins).toBe(1);
    });
  });

  describe('inviteMember / reinvitation', () => {
    it('creates an invited OPERATOR membership for a new member', async () => {
      const admin = await makeUser();
      const member = await makeUser();
      const { organization } = await bootstrap(admin, 'invite-org');

      const invited = await inviteMember({
        organizationId: organization._id,
        userId: member._id,
        actorUserId: admin._id,
      });
      expect(invited.status).toBe('invited');
      expect(invited.role).toBe('OPERATOR');
      expect(await Membership.countDocuments({ organizationId: organization._id })).toBe(2);
    });

    it('reuses the same record when reinviting a removed member', async () => {
      const admin = await makeUser();
      const member = await makeUser();
      const org = await orgWithMembers(admin, [{ user: member, role: 'OPERATOR' }], 'reinvite-org');

      await revokeMembership({
        organizationId: org._id,
        userId: member._id,
        actorUserId: admin._id,
      });
      const reinvited = await inviteMember({
        organizationId: org._id,
        userId: member._id,
        actorUserId: admin._id,
      });

      expect(reinvited.status).toBe('invited');
      expect(await Membership.countDocuments({ organizationId: org._id, userId: member._id })).toBe(1);
    });

    it('is idempotent for already-active memberships', async () => {
      const admin = await makeUser();
      const member = await makeUser();
      const org = await orgWithMembers(admin, [{ user: member, role: 'OPERATOR' }], 'idem-org');

      const again = await inviteMember({
        organizationId: org._id,
        userId: member._id,
        actorUserId: admin._id,
      });
      expect(again.status).toBe('active');
      expect(await Membership.countDocuments({ organizationId: org._id })).toBe(2);
    });
  });
});
