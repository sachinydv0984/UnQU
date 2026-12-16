import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { tenantOrgFilter } from '../src/lib/tenantScope.js';
import type { TenantContext } from '../src/middleware/tenantContext.js';
import { User } from '../src/models/user.model.js';
import { Organization } from '../src/models/organization.model.js';
import { Membership } from '../src/models/membership.model.js';
import { hashPassword } from '../src/lib/password.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let seq = 0;

async function makeOrgWithMember(slugPrefix: string) {
  seq += 1;
  const organization = await Organization.create({ name: `Org ${seq}`, slug: `${slugPrefix}-${seq}` });
  const user = await User.create({
    name: `User ${seq}`,
    email: `scope${seq}@example.com`,
    passwordHash: hashPassword('password-123'),
  });
  const membership = await Membership.create({
    userId: user._id,
    organizationId: organization._id,
    role: 'ORG_ADMIN',
    status: 'active',
  });
  const tenant: TenantContext = {
    userId: user._id,
    organizationId: organization._id,
    role: 'ORG_ADMIN',
  };
  return { organization, user, membership, tenant };
}

describe('tenant-scoped query convention (DATABASE_SCHEMA §5)', () => {
  beforeAll(connectTestDb);
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('tenantOrgFilter restricts reads to the verified organization', async () => {
    const a = await makeOrgWithMember('scope-a');
    const b = await makeOrgWithMember('scope-b');
    // extra member rows inside each org to prove filtering, not emptiness
    await Membership.create({
      userId: (await User.create({ name: 'X', email: `x${seq}@e.com`, passwordHash: hashPassword('p') }))._id,
      organizationId: b.organization._id,
      role: 'OPERATOR',
      status: 'active',
    });

    const docs = await Membership.find(tenantOrgFilter(a.tenant));
    expect(docs).toHaveLength(1);
    expect(docs[0].organizationId.equals(a.organization._id)).toBe(true);
    expect(docs.some((d) => d.organizationId.equals(b.organization._id))).toBe(false);
  });

  it('cross-tenant update via scoped filter cannot modify another org\'s document', async () => {
    const a = await makeOrgWithMember('upd-a');
    const b = await makeOrgWithMember('upd-b');

    const result = await Membership.updateOne(
      { _id: b.membership._id, ...tenantOrgFilter(a.tenant) },
      { $set: { role: 'OPERATOR' } },
    );
    expect(result.matchedCount).toBe(0);
    expect(result.modifiedCount).toBe(0);

    const untouched = await Membership.findById(b.membership._id);
    expect(untouched?.role).toBe('ORG_ADMIN');
  });

  it('cross-tenant delete via scoped filter cannot remove another org\'s document', async () => {
    const a = await makeOrgWithMember('del-a');
    const b = await makeOrgWithMember('del-b');

    const result = await Membership.deleteOne({
      _id: b.membership._id,
      ...tenantOrgFilter(a.tenant),
    });
    expect(result.deletedCount).toBe(0);
    expect(await Membership.findById(b.membership._id)).not.toBeNull();
  });

  it('tenant filter composes inside aggregation $match', async () => {
    const a = await makeOrgWithMember('agg-a');
    const b = await makeOrgWithMember('agg-b');

    const pipeline = [
      { $match: { ...tenantOrgFilter(a.tenant) } },
      { $group: { _id: '$organizationId', count: { $sum: 1 } } },
    ];
    const result = await Membership.aggregate(pipeline);
    expect(result).toHaveLength(1);
    expect(result[0]._id.equals(a.organization._id)).toBe(true);
    expect(result[0].count).toBe(1);
  });

  it('tenantOrgFilter carries the verified ObjectId, not a client string', () => {
    const tenant: TenantContext = {
      userId: new Types.ObjectId(),
      organizationId: new Types.ObjectId(),
      role: 'OPERATOR',
    };
    const filter = tenantOrgFilter(tenant);
    expect(filter.organizationId).toBe(tenant.organizationId);
    expect(filter.organizationId).toBeInstanceOf(Types.ObjectId);
  });
});
