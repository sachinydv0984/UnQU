import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Membership } from '../src/models/membership.model.js';
import { Organization } from '../src/models/organization.model.js';
import { User } from '../src/models/user.model.js';
import { hashPassword } from '../src/lib/password.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let user: InstanceType<typeof User>;
let org: InstanceType<typeof Organization>;

async function makeUser(email = 'member@example.com') {
  return User.create({
    name: 'Member',
    email,
    passwordHash: hashPassword('password-123'),
  });
}

async function makeOrg(slug = 'test-org') {
  return Organization.create({ name: 'Test Org', slug });
}

async function makeMembership(overrides: Record<string, unknown> = {}) {
  return Membership.create({
    userId: user._id,
    organizationId: org._id,
    role: 'OPERATOR',
    ...overrides,
  });
}

describe('Membership model (in-memory replica set)', () => {
  beforeAll(connectTestDb);
  beforeEach(async () => {
    await clearTestDb();
    user = await makeUser();
    org = await makeOrg();
  });
  afterAll(disconnectTestDb);

  it('creates a valid membership with defaults', async () => {
    const m = await makeMembership();
    expect(m.status).toBe('active');
    expect(m.userId.equals(user._id)).toBe(true);
    expect(m.organizationId.equals(org._id)).toBe(true);
  });

  it('rejects missing userId / organizationId / role', async () => {
    await expect(makeMembership({ userId: undefined })).rejects.toThrow(/userId/);
    await expect(makeMembership({ organizationId: undefined })).rejects.toThrow(/organizationId/);
    await expect(makeMembership({ role: undefined })).rejects.toThrow(/role/);
  });

  it('rejects invalid role and status values', async () => {
    await expect(makeMembership({ role: 'SUPERUSER' })).rejects.toThrow(/role/i);
    await expect(makeMembership({ status: 'banned' })).rejects.toThrow(/status/i);
  });

  it('rejects malformed ObjectIds', async () => {
    await expect(makeMembership({ userId: 'not-an-objectid' })).rejects.toThrow();
  });

  it('accepts all documented statuses', async () => {
    for (const status of ['invited', 'active', 'removed']) {
      const m = await makeMembership({ status });
      expect(m.status).toBe(status);
      await m.deleteOne();
    }
  });

  it('has a real compound unique index on userId+organizationId', async () => {
    await Membership.ensureIndexes();
    const indexes = await Membership.collection.indexes();
    const compound = indexes.find(
      (i) => i.key?.userId === 1 && i.key?.organizationId === 1,
    );
    expect(compound?.unique).toBe(true);
  });

  it('rejects duplicate membership for same user+org', async () => {
    await makeMembership();
    await expect(makeMembership()).rejects.toMatchObject({ code: 11000 });
  });

  it('prevents duplicate memberships under concurrent creation', async () => {
    const results = await Promise.allSettled([makeMembership(), makeMembership()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await Membership.countDocuments()).toBe(1);
  });

  it('allows the same user different roles in different organizations', async () => {
    const org2 = await makeOrg('second-org');
    await makeMembership({ role: 'ORG_ADMIN' });
    const m2 = await makeMembership({ organizationId: org2._id, role: 'OPERATOR' });
    expect(m2.role).toBe('OPERATOR');
    expect(await Membership.countDocuments({ userId: user._id })).toBe(2);
  });

  it('removed membership is distinguishable from active', async () => {
    const m = await makeMembership({ status: 'removed' });
    const active = await Membership.find({ organizationId: org._id, status: 'active' });
    expect(active).toHaveLength(0);
    expect(m.status).toBe('removed');
  });

  it('does not embed membership data in User', async () => {
    const paths = Object.keys(User.schema.paths);
    for (const forbidden of ['memberships', 'organizationId', 'role']) {
      expect(paths).not.toContain(forbidden);
    }
  });

  it('supports ObjectId string references', async () => {
    const m = await Membership.create({
      userId: user._id.toString(),
      organizationId: org._id.toString(),
      role: 'OPERATOR',
    });
    expect(m.userId.equals(new Types.ObjectId(user._id))).toBe(true);
  });
});
