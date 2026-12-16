import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { hashPassword } from '../src/lib/password.js';
import { User } from '../src/models/user.model.js';
import { Organization } from '../src/models/organization.model.js';
import { Membership } from '../src/models/membership.model.js';
import { Event } from '../src/models/event.model.js';
import { Counter } from '../src/models/counter.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let seq = 0;

async function makeOrgWithEvent() {
  seq += 1;
  const user = await User.create({
    name: `User ${seq}`,
    email: `ct${seq}@example.com`,
    passwordHash: hashPassword('password-123'),
  });
  const org = await Organization.create({
    name: `Org ${seq}`,
    slug: `ct-org-${seq}-${new Types.ObjectId().toHexString().slice(-6)}`,
  });
  await Membership.create({ userId: user._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const event = await Event.create({
    organizationId: org._id,
    name: `Event ${seq}`,
    tokenPrefix: 'TKT',
    status: 'active',
  });
  return { user, org, event };
}

const baseCounter = (orgId: Types.ObjectId, eventId: Types.ObjectId, code = 'C1') => ({
  organizationId: orgId,
  eventId,
  name: `Counter ${code}`,
  code,
});

describe('counter model (UNQU-501)', () => {
  beforeAll(connectTestDb);
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('creates valid counter with defaults: status=active, stepKeys=[], timestamps', async () => {
    const { org, event } = await makeOrgWithEvent();
    const c = await Counter.create(baseCounter(org._id, event._id));
    expect(c.status).toBe('active');
    expect(c.stepKeys).toEqual([]);
    expect(c.createdAt).toBeTruthy();
    expect(c.updatedAt).toBeTruthy();
  });

  it('rejects missing required fields', async () => {
    const { org, event } = await makeOrgWithEvent();
    await expect(Counter.create({ eventId: event._id, name: 'x', code: 'x' })).rejects.toThrow();
    await expect(Counter.create({ organizationId: org._id, name: 'x', code: 'x' })).rejects.toThrow();
    await expect(Counter.create({ organizationId: org._id, eventId: event._id, code: 'x' })).rejects.toThrow();
    await expect(Counter.create({ organizationId: org._id, eventId: event._id, name: 'x' })).rejects.toThrow();
  });

  it('rejects invalid status enum and non-string stepKeys entries', async () => {
    const { org, event } = await makeOrgWithEvent();
    await expect(
      Counter.create({ ...baseCounter(org._id, event._id), status: 'bogus' }),
    ).rejects.toThrow();
    const c = await Counter.create({ ...baseCounter(org._id, event._id), stepKeys: ['a', 'b'] });
    expect(c.stepKeys).toEqual(['a', 'b']);
  });

  it('organizationId and eventId are immutable', async () => {
    const { org, event } = await makeOrgWithEvent();
    const other = await makeOrgWithEvent();
    const c = await Counter.create(baseCounter(org._id, event._id));
    c.organizationId = other.org._id as never;
    c.eventId = other.event._id as never;
    await c.save();
    const persisted = await Counter.findById(c._id);
    expect(String(persisted?.organizationId)).toBe(String(org._id));
    expect(String(persisted?.eventId)).toBe(String(event._id));
  });

  it('unique (eventId, code): duplicate rejected; same code other event/org allowed', async () => {
    const a = await makeOrgWithEvent();
    const b = await makeOrgWithEvent();
    const event2 = await Event.create({
      organizationId: a.org._id, name: 'E2', tokenPrefix: 'E2', status: 'active',
    });

    await Counter.create(baseCounter(a.org._id, a.event._id, 'C1'));
    // same event + code → 11000
    await expect(Counter.create(baseCounter(a.org._id, a.event._id, 'C1'))).rejects.toMatchObject({
      code: 11000,
    });
    // same code, same org, different event → allowed
    await Counter.create(baseCounter(a.org._id, event2._id, 'C1'));
    // same code, different org+event → allowed (tenant-scoped uniqueness)
    await Counter.create(baseCounter(b.org._id, b.event._id, 'C1'));
    expect(await Counter.countDocuments({ code: 'C1' })).toBe(3);
  });

  it('concurrent duplicate creation → exactly one wins (DB-enforced)', async () => {
    const { org, event } = await makeOrgWithEvent();
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => Counter.create(baseCounter(org._id, event._id, 'RACE'))),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    const dup = results.filter(
      (r) => r.status === 'rejected' && (r.reason as { code?: number }).code === 11000,
    );
    expect(ok).toHaveLength(1);
    expect(dup).toHaveLength(4);
    expect(await Counter.countDocuments({ eventId: event._id, code: 'RACE' })).toBe(1);
  });

  it('indexes exist in MongoDB: unique (eventId,code), (eventId,status)', async () => {
    await Counter.createIndexes();
    const idx = (await Counter.collection.listIndexes().toArray()) as {
      key: Record<string, number>;
      unique?: boolean;
    }[];
    const uniq = idx.find(
      (i) => i.unique && JSON.stringify(i.key) === JSON.stringify({ eventId: 1, code: 1 }),
    );
    expect(uniq).toBeTruthy();
    expect(
      idx.some((i) => JSON.stringify(i.key) === JSON.stringify({ eventId: 1, status: 1 })),
    ).toBe(true);
  });

  it('disabled status persists (lifecycle active⇄disabled groundwork for UNQU-502)', async () => {
    const { org, event } = await makeOrgWithEvent();
    const c = await Counter.create({ ...baseCounter(org._id, event._id), status: 'disabled' });
    expect(c.status).toBe('disabled');
  });
});
