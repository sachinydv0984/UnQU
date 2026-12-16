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

async function makeTenant(opts: {
  role?: MembershipRole;
  membershipStatus?: MembershipStatus;
  orgStatus?: 'active' | 'suspended';
  userStatus?: 'active' | 'suspended';
} = {}): Promise<Fixture> {
  seq += 1;
  const org = await Organization.create({
    name: `Org ${seq}`,
    slug: `tc-org-${seq}`,
    status: opts.orgStatus ?? 'active',
  });
  const user = await User.create({
    name: `User ${seq}`,
    email: `tc${seq}@example.com`,
    passwordHash: hashPassword('password-123'),
    status: opts.userStatus ?? 'active',
  });
  const membership = await Membership.create({
    userId: user._id,
    organizationId: org._id,
    role: opts.role ?? 'ORG_ADMIN',
    status: opts.membershipStatus ?? 'active',
  });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  return { org, user, membership, token };
}

const getOrg = (app: Express, orgId: string, token?: string) => {
  const req = request(app).get(`/api/v1/organizations/${orgId}`);
  return token ? req.set('Authorization', `Bearer ${token}`) : req;
};
const patchOrg = (app: Express, orgId: string, token: string, body: unknown) =>
  request(app)
    .patch(`/api/v1/organizations/${orgId}`)
    .set('Authorization', `Bearer ${token}`)
    .send(body as object);

describe('tenant context + RBAC (UNQU-205)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  describe('authentication gate', () => {
    it('rejects unauthenticated requests', async () => {
      const { org } = await makeTenant();
      const res = await getOrg(app, String(org._id));
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    });

    it('rejects invalid/expired tokens before tenant resolution', async () => {
      const { org } = await makeTenant();
      const res = await getOrg(app, String(org._id), 'garbage');
      expect(res.status).toBe(401);
    });

    it('rejects suspended users even with valid token', async () => {
      const { org, user, token } = await makeTenant({ userStatus: 'suspended' });
      const res = await getOrg(app, String(org._id), token);
      expect(res.status).toBe(401);
      expect(user.status).toBe('suspended');
    });
  });

  describe('tenant resolution', () => {
    it('attaches verified tenant context for an active member', async () => {
      const { org, token } = await makeTenant({ role: 'ORG_ADMIN' });
      const res = await getOrg(app, String(org._id), token);
      expect(res.status).toBe(200);
      expect(res.body.data.organization.slug).toBe(org.slug);
      expect(JSON.stringify(res.body)).not.toContain('adminOpsVersion');
    });

    it('denies users with no membership — identical 404 to nonexistent org', async () => {
      const member = await makeTenant();
      const outsider = await makeTenant();
      const ghostId = new Types.ObjectId().toString();

      const crossTenant = await getOrg(app, String(member.org._id), outsider.token);
      const nonexistent = await getOrg(app, ghostId, outsider.token);

      expect(crossTenant.status).toBe(404);
      expect(nonexistent.status).toBe(404);
      expect(crossTenant.body).toEqual(nonexistent.body);
      expect(crossTenant.body.error.code).toBe('ORGANIZATION_NOT_FOUND');
    });

    it('rejects invited and removed memberships', async () => {
      const invited = await makeTenant({ membershipStatus: 'invited' });
      const removed = await makeTenant({ membershipStatus: 'removed' });

      expect((await getOrg(app, String(invited.org._id), invited.token)).status).toBe(404);
      expect((await getOrg(app, String(removed.org._id), removed.token)).status).toBe(404);
    });

    it('rejects members of suspended organizations with 403', async () => {
      const { org, token } = await makeTenant({ orgStatus: 'suspended' });
      const res = await getOrg(app, String(org._id), token);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ORGANIZATION_SUSPENDED');
    });

    it('rejects malformed and nonexistent org identifiers', async () => {
      const { token } = await makeTenant();
      expect((await getOrg(app, 'not-an-id', token)).status).toBe(400);
      expect((await getOrg(app, new Types.ObjectId().toString(), token)).status).toBe(404);
    });

    it('rejects conflicting client-supplied org identifiers', async () => {
      const a = await makeTenant();
      const b = await makeTenant();

      // header conflict
      const viaHeader = await request(app)
        .get(`/api/v1/organizations/${a.org._id}`)
        .set('Authorization', `Bearer ${a.token}`)
        .set('x-organization-id', String(b.org._id));
      expect(viaHeader.status).toBe(400);
      expect(viaHeader.body.error.code).toBe('TENANT_MISMATCH');

      // query conflict
      const viaQuery = await request(app)
        .get(`/api/v1/organizations/${a.org._id}?organizationId=${b.org._id}`)
        .set('Authorization', `Bearer ${a.token}`);
      expect(viaQuery.status).toBe(400);
      expect(viaQuery.body.error.code).toBe('TENANT_MISMATCH');

      // matching identifiers are accepted
      const matching = await request(app)
        .get(`/api/v1/organizations/${a.org._id}?organizationId=${a.org._id}`)
        .set('Authorization', `Bearer ${a.token}`)
        .set('x-organization-id', String(a.org._id));
      expect(matching.status).toBe(200);
    });

    it('reflects live membership changes on the next request', async () => {
      const { org, membership, token } = await makeTenant();
      expect((await getOrg(app, String(org._id), token)).status).toBe(200);

      await Membership.updateOne({ _id: membership._id }, { $set: { status: 'removed' } });
      expect((await getOrg(app, String(org._id), token)).status).toBe(404);
    });

    it('reflects live role changes on the next request', async () => {
      const { org, membership, token } = await makeTenant({ role: 'ORG_ADMIN' });
      expect((await patchOrg(app, String(org._id), token, { name: 'Renamed' })).status).toBe(200);

      await Membership.updateOne({ _id: membership._id }, { $set: { role: 'OPERATOR' } });
      const res = await patchOrg(app, String(org._id), token, { name: 'Again' });
      expect(res.status).toBe(403);
    });
  });

  describe('RBAC', () => {
    it('ORG_ADMIN can update organization (org:manage)', async () => {
      const { org, token } = await makeTenant({ role: 'ORG_ADMIN' });
      const res = await patchOrg(app, String(org._id), token, { name: 'New Name', settings: { timezone: 'UTC' } });
      expect(res.status).toBe(200);
      expect(res.body.data.organization.name).toBe('New Name');

      const persisted = await Organization.findById(org._id);
      expect(persisted?.name).toBe('New Name');
      expect(persisted?.settings?.timezone).toBe('UTC');
    });

    it('OPERATOR cannot update organization — 403 FORBIDDEN', async () => {
      const { org, token } = await makeTenant({ role: 'OPERATOR' });
      // operator CAN read (org:read) but not manage
      expect((await getOrg(app, String(org._id), token)).status).toBe(200);
      const res = await patchOrg(app, String(org._id), token, { name: 'Nope' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('client cannot escalate via body fields (slug/status/role rejected)', async () => {
      const { org, token } = await makeTenant({ role: 'ORG_ADMIN' });
      for (const body of [
        { slug: 'hacked-slug' },
        { status: 'suspended' },
        { role: 'SUPER_ADMIN' },
        { organizationId: new Types.ObjectId().toString() },
      ]) {
        const res = await patchOrg(app, String(org._id), token, body);
        expect(res.status).toBe(400);
      }
      const persisted = await Organization.findById(org._id);
      expect(persisted?.slug).toBe(org.slug);
      expect(persisted?.status).toBe('active');
    });

    it('rejects empty update bodies', async () => {
      const { org, token } = await makeTenant();
      const res = await patchOrg(app, String(org._id), token, {});
      expect(res.status).toBe(400);
    });
  });
});
