import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { Types } from 'mongoose';
import { createApp } from '../src/app.js';
import { signAccessToken } from '../src/lib/jwt.js';
import { hashPassword } from '../src/lib/password.js';
import { User } from '../src/models/user.model.js';
import { Organization } from '../src/models/organization.model.js';
import { Membership, type MembershipRole, type MembershipStatus } from '../src/models/membership.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

interface Fixture {
  org: InstanceType<typeof Organization>;
  user: InstanceType<typeof User>;
  membership: InstanceType<typeof Membership>;
  token: string;
}

async function makeUser(status: 'active' | 'suspended' = 'active') {
  seq += 1;
  return User.create({
    name: `User ${seq}`,
    email: `mem${seq}@example.com`,
    passwordHash: hashPassword('password-123'),
    status,
  });
}

async function makeOrg(slug?: string, status: 'active' | 'suspended' = 'active') {
  seq += 1;
  return Organization.create({ name: `Org ${seq}`, slug: slug ?? `mem-org-${seq}`, status });
}

async function makeTenant(opts: {
  role?: MembershipRole;
  membershipStatus?: MembershipStatus;
  orgStatus?: 'active' | 'suspended';
  userStatus?: 'active' | 'suspended';
} = {}): Promise<Fixture> {
  const org = await makeOrg(undefined, opts.orgStatus);
  const user = await makeUser(opts.userStatus);
  const membership = await Membership.create({
    userId: user._id,
    organizationId: org._id,
    role: opts.role ?? 'ORG_ADMIN',
    status: opts.membershipStatus ?? 'active',
  });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { org, user, membership, token };
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const base = (orgId: string) => `/api/v1/organizations/${orgId}`;

describe('member routes — tenant isolation (UNQU-206)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  describe('GET /:orgId/members', () => {
    it('lists only the verified tenant\'s memberships', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      // extra member inside org B that must never appear in A's list
      const bMember = await makeUser();
      await Membership.create({
        userId: bMember._id, organizationId: b.org._id, role: 'OPERATOR', status: 'active',
      });

      const res = await request(app).get(`${base(a.org._id)}/members`).set(auth(a.token));
      expect(res.status).toBe(200);
      const members = res.body.data.members;
      expect(members).toHaveLength(1);
      expect(members[0].userId).toBe(String(a.user._id));
      expect(JSON.stringify(res.body)).not.toContain(String(b.user._id));
      expect(JSON.stringify(res.body)).not.toContain(String(bMember._id));
    });

    it('denies OPERATOR (no member:read) and unauthenticated callers', async () => {
      const admin = await makeTenant();
      const op = await makeTenant({ role: 'OPERATOR' });
      // put operator into admin's org too
      await Membership.create({
        userId: op.user._id, organizationId: admin.org._id, role: 'OPERATOR', status: 'active',
      });

      expect((await request(app).get(`${base(admin.org._id)}/members`).set(auth(op.token))).status).toBe(403);
      expect((await request(app).get(`${base(admin.org._id)}/members`)).status).toBe(401);
    });

    it('denies non-members with the same 404 as a nonexistent org', async () => {
      const a = await makeTenant();
      const outsider = await makeTenant();
      const res = await request(app).get(`${base(a.org._id)}/members`).set(auth(outsider.token));
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('ORGANIZATION_NOT_FOUND');
    });
  });

  describe('GET /:orgId/members/:userId', () => {
    it('returns the membership for a same-tenant user', async () => {
      const admin = await makeTenant();
      const member = await makeUser();
      await Membership.create({
        userId: member._id, organizationId: admin.org._id, role: 'OPERATOR', status: 'active',
      });

      const res = await request(app)
        .get(`${base(admin.org._id)}/members/${member._id}`)
        .set(auth(admin.token));
      expect(res.status).toBe(200);
      expect(res.body.data.member.role).toBe('OPERATOR');
      expect(res.body.data.member.user.email).toBe(member.email);
    });

    it('cannot read a member of another org via manipulated userId', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      const bOnly = await makeUser();
      await Membership.create({
        userId: bOnly._id, organizationId: b.org._id, role: 'OPERATOR', status: 'active',
      });

      // org A admin asks for org B's member under org A's path
      const res = await request(app)
        .get(`${base(a.org._id)}/members/${bOnly._id}`)
        .set(auth(a.token));
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('MEMBERSHIP_NOT_FOUND');
      expect(JSON.stringify(res.body)).not.toContain(bOnly.email);
    });

    it('cannot reach org B members through org B path without membership', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      const res = await request(app)
        .get(`${base(b.org._id)}/members/${b.user._id}`)
        .set(auth(a.token));
      expect(res.status).toBe(404);
    });
  });

  describe('POST /:orgId/members (invite)', () => {
    it('invites an existing user into the verified tenant only', async () => {
      const admin = await makeTenant();
      const invitee = await makeUser();

      const res = await request(app)
        .post(`${base(admin.org._id)}/members`)
        .set(auth(admin.token))
        .send({ userId: String(invitee._id), role: 'OPERATOR' });
      expect(res.status).toBe(201);
      expect(res.body.data.member.status).toBe('invited');
      expect(res.body.data.member.role).toBe('OPERATOR');

      const m = await Membership.findOne({ organizationId: admin.org._id, userId: invitee._id });
      expect(m?.status).toBe('invited');
    });

    it('is idempotent for repeat invites (200, same record)', async () => {
      const admin = await makeTenant();
      const invitee = await makeUser();
      const body = { userId: String(invitee._id) };

      const first = await request(app).post(`${base(admin.org._id)}/members`).set(auth(admin.token)).send(body);
      const second = await request(app).post(`${base(admin.org._id)}/members`).set(auth(admin.token)).send(body);
      expect(first.status).toBe(201);
      expect(second.status).toBe(200);
      expect(second.body.data.member.id).toBe(first.body.data.member.id);
      expect(await Membership.countDocuments({ userId: invitee._id })).toBe(1);
    });

    it('rejects nonexistent users and operator actors', async () => {
      const admin = await makeTenant();
      const op = await makeTenant({ role: 'OPERATOR' });
      await Membership.create({
        userId: op.user._id, organizationId: admin.org._id, role: 'OPERATOR', status: 'active',
      });
      const ghost = new Types.ObjectId().toString();

      const badUser = await request(app)
        .post(`${base(admin.org._id)}/members`)
        .set(auth(admin.token))
        .send({ userId: ghost });
      expect(badUser.status).toBe(404);

      const denied = await request(app)
        .post(`${base(admin.org._id)}/members`)
        .set(auth(op.token))
        .send({ userId: String((await makeUser())._id) });
      expect(denied.status).toBe(403);
    });
  });

  describe('PATCH /:orgId/members/:userId (role)', () => {
    it('changes a member role within the tenant', async () => {
      const admin = await makeTenant();
      const op = await makeUser();
      await Membership.create({
        userId: op._id, organizationId: admin.org._id, role: 'OPERATOR', status: 'active',
      });

      const res = await request(app)
        .patch(`${base(admin.org._id)}/members/${op._id}`)
        .set(auth(admin.token))
        .send({ role: 'ORG_ADMIN' });
      expect(res.status).toBe(200);
      expect(res.body.data.member.role).toBe('ORG_ADMIN');
    });

    it('cannot modify a member of another org (cross-tenant userId → 404)', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      const bMember = await makeUser();
      await Membership.create({
        userId: bMember._id, organizationId: b.org._id, role: 'OPERATOR', status: 'active',
      });

      const res = await request(app)
        .patch(`${base(a.org._id)}/members/${bMember._id}`)
        .set(auth(a.token))
        .send({ role: 'ORG_ADMIN' });
      expect(res.status).toBe(404);

      const untouched = await Membership.findOne({ organizationId: b.org._id, userId: bMember._id });
      expect(untouched?.role).toBe('OPERATOR');
    });

    it('enforces the last-admin invariant through the API', async () => {
      const admin = await makeTenant();
      const res = await request(app)
        .patch(`${base(admin.org._id)}/members/${admin.user._id}`)
        .set(auth(admin.token))
        .send({ role: 'OPERATOR' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LAST_ADMIN');
    });

    it('rejects operator actors and invalid roles', async () => {
      const admin = await makeTenant();
      const op = await makeUser();
      const opMembership = await Membership.create({
        userId: op._id, organizationId: admin.org._id, role: 'OPERATOR', status: 'active',
      });
      const opToken = signAccessToken({ id: String(op._id), authVersion: op.authVersion });

      const denied = await request(app)
        .patch(`${base(admin.org._id)}/members/${admin.user._id}`)
        .set(auth(opToken))
        .send({ role: 'OPERATOR' });
      expect(denied.status).toBe(403);

      const badRole = await request(app)
        .patch(`${base(admin.org._id)}/members/${op._id}`)
        .set(auth(admin.token))
        .send({ role: 'SUPER_ADMIN' });
      expect(badRole.status).toBe(400);
      expect(opMembership.role).toBe('OPERATOR');
    });
  });

  describe('DELETE /:orgId/members/:userId (revoke)', () => {
    it('revokes a member within the tenant', async () => {
      const admin = await makeTenant();
      const member = await makeUser();
      await Membership.create({
        userId: member._id, organizationId: admin.org._id, role: 'OPERATOR', status: 'active',
      });

      const res = await request(app)
        .delete(`${base(admin.org._id)}/members/${member._id}`)
        .set(auth(admin.token));
      expect(res.status).toBe(200);
      expect(res.body.data.member.status).toBe('removed');

      // removed membership can no longer authenticate tenant context
      const memberToken = signAccessToken({ id: String(member._id), authVersion: member.authVersion });
      const after = await request(app)
        .get(`${base(admin.org._id)}/members`)
        .set(auth(memberToken));
      expect(after.status).toBe(404);
    });

    it('cannot revoke a member of another org', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      const res = await request(app)
        .delete(`${base(a.org._id)}/members/${b.user._id}`)
        .set(auth(a.token));
      expect(res.status).toBe(404);

      const still = await Membership.findOne({ organizationId: b.org._id, userId: b.user._id });
      expect(still?.status).toBe('active');
    });

    it('protects the last admin from removal', async () => {
      const admin = await makeTenant();
      const res = await request(app)
        .delete(`${base(admin.org._id)}/members/${admin.user._id}`)
        .set(auth(admin.token));
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LAST_ADMIN');
    });
  });

  describe('schema-level ownership (AC-07..10)', () => {
    it('membership userId and organizationId are immutable', async () => {
      const a = await makeTenant();
      const otherOrg = await makeOrg('other-org');
      const otherUser = await makeUser();

      await Membership.updateOne(
        { _id: a.membership._id },
        { $set: { organizationId: otherOrg._id, userId: otherUser._id } },
      );
      const after = await Membership.findById(a.membership._id);
      expect(after?.organizationId.equals(a.org._id)).toBe(true);
      expect(after?.userId.equals(a.user._id)).toBe(true);
    });

    it('same user may hold memberships in different orgs (tenant-scoped uniqueness)', async () => {
      const a = await makeTenant();
      const orgB = await makeOrg('second-org');
      await Membership.create({
        userId: a.user._id, organizationId: orgB._id, role: 'OPERATOR', status: 'active',
      });
      expect(await Membership.countDocuments({ userId: a.user._id })).toBe(2);
    });
  });
});
