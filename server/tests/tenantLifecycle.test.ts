import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { Types } from 'mongoose';
import { createApp } from '../src/app.js';
import { signAccessToken } from '../src/lib/jwt.js';
import { hashPassword } from '../src/lib/password.js';
import { User } from '../src/models/user.model.js';
import { Organization } from '../src/models/organization.model.js';
import { Membership } from '../src/models/membership.model.js';
import { updateOrganizationDetails } from '../src/services/organization.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;

async function makeUser() {
  seq += 1;
  return User.create({
    name: `User ${seq}`,
    email: `lc${seq}@example.com`,
    passwordHash: hashPassword('password-123'),
  });
}

async function makeOrg() {
  seq += 1;
  return Organization.create({ name: `Org ${seq}`, slug: `lc-org-${seq}` });
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const orgPath = (orgId: string | Types.ObjectId) => `/api/v1/organizations/${orgId}`;

describe('authorization lifecycle & per-tenant roles (UNQU-207)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('same user resolves different roles per organization with one token', async () => {
    const user = await makeUser();
    const orgA = await makeOrg();
    const orgB = await makeOrg();
    await Membership.create({ userId: user._id, organizationId: orgA._id, role: 'ORG_ADMIN', status: 'active' });
    await Membership.create({ userId: user._id, organizationId: orgB._id, role: 'OPERATOR', status: 'active' });
    const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });

    // Admin powers in A
    expect((await request(app).patch(orgPath(orgA._id)).set(auth(token)).send({ name: 'A2' })).status).toBe(200);
    expect((await request(app).get(`${orgPath(orgA._id)}/members`).set(auth(token))).status).toBe(200);

    // Operator powers in B — read org OK, everything else denied
    expect((await request(app).get(orgPath(orgB._id)).set(auth(token))).status).toBe(200);
    expect((await request(app).patch(orgPath(orgB._id)).set(auth(token)).send({ name: 'B2' })).status).toBe(403);
    expect((await request(app).get(`${orgPath(orgB._id)}/members`).set(auth(token))).status).toBe(403);
    expect((await request(app).post(`${orgPath(orgB._id)}/members`).set(auth(token)).send({ userId: String(user._id) })).status).toBe(403);
  });

  it('role downgrade takes effect on the very next request (no stale authz)', async () => {
    const user = await makeUser();
    const org = await makeOrg();
    const membership = await Membership.create({
      userId: user._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active',
    });
    const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });

    expect((await request(app).patch(orgPath(org._id)).set(auth(token)).send({ name: 'X' })).status).toBe(200);
    await Membership.updateOne({ _id: membership._id }, { $set: { role: 'OPERATOR' } });
    expect((await request(app).patch(orgPath(org._id)).set(auth(token)).send({ name: 'Y' })).status).toBe(403);
  });

  it('accepts equivalent ObjectIds regardless of hex case in conflict hints', async () => {
    const user = await makeUser();
    const org = await makeOrg();
    await Membership.create({ userId: user._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
    const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });

    const upper = String(org._id).toUpperCase();
    const res = await request(app)
      .get(`${orgPath(org._id)}?organizationId=${upper}`)
      .set(auth(token));
    expect(res.status).toBe(200);
  });

  it('service-layer org update refuses suspended organizations (TOCTOU guard)', async () => {
    const org = await makeOrg();
    await Organization.updateOne({ _id: org._id }, { $set: { status: 'suspended' } });
    await expect(
      updateOrganizationDetails(org._id, { name: 'Should Fail' }),
    ).rejects.toMatchObject({ statusCode: 404 });
    const persisted = await Organization.findById(org._id);
    expect(persisted?.name).toBe(org.name);
  });

  it('manipulated orgId in path cannot escape tenant verification', async () => {
    const user = await makeUser();
    const orgA = await makeOrg();
    const orgB = await makeOrg();
    await Membership.create({ userId: user._id, organizationId: orgA._id, role: 'ORG_ADMIN', status: 'active' });
    const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });

    // Swap path to org B — user has no membership there
    for (const attempt of [
      request(app).get(orgPath(orgB._id)).set(auth(token)),
      request(app).get(`${orgPath(orgB._id)}/members`).set(auth(token)),
      request(app).patch(orgPath(orgB._id)).set(auth(token)).send({ name: 'Pwned' }),
      request(app).delete(`${orgPath(orgB._id)}/members/${user._id}`).set(auth(token)),
    ]) {
      const res = await attempt;
      expect(res.status).toBe(404);
    }
    expect((await Organization.findById(orgB._id))?.name).toBe(orgB.name);
  });
});
