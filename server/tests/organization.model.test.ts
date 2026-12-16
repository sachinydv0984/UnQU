import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Organization } from '../src/models/organization.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

async function createOrg(overrides: Record<string, unknown> = {}) {
  return Organization.create({ name: 'City Hospital', slug: 'city-hospital', ...overrides });
}

describe('Organization model (in-memory replica set)', () => {
  beforeAll(connectTestDb);
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('creates a valid organization with defaults', async () => {
    const org = await createOrg();
    expect(org._id).toBeDefined();
    expect(org.status).toBe('active');
    expect(org.createdAt).toBeInstanceOf(Date);
  });

  it('rejects missing name and missing slug', async () => {
    await expect(createOrg({ name: undefined })).rejects.toThrow(/name/);
    await expect(createOrg({ slug: undefined })).rejects.toThrow(/slug/);
  });

  it('rejects invalid slug formats', async () => {
    for (const slug of ['Bad Slug!', 'a--b', '-lead', 'trail-', 'under_score', 'UPPER!!']) {
      await expect(createOrg({ slug })).rejects.toThrow();
    }
  });

  it('normalizes slug case and whitespace', async () => {
    const org = await createOrg({ slug: '  My-Clinic  ' });
    expect(org.slug).toBe('my-clinic');
    const org2 = await createOrg({ name: 'Other', slug: 'LOUD-NAME' });
    expect(org2.slug).toBe('loud-name');
  });

  it('rejects reserved slugs', async () => {
    for (const slug of ['admin', 'api', 'auth', 'login', 'register', 'settings', 'support']) {
      await expect(createOrg({ slug })).rejects.toThrow(/reserved/i);
    }
  });

  it('rejects invalid status and accepts suspended', async () => {
    await expect(createOrg({ status: 'deleted' })).rejects.toThrow(/status/i);
    const org = await createOrg({ status: 'suspended' });
    expect(org.status).toBe('suspended');
  });

  it('has a real unique index on slug', async () => {
    const indexes = await Organization.collection.indexes();
    const slugIndex = indexes.find((i) => i.key?.slug === 1);
    expect(slugIndex?.unique).toBe(true);
  });

  it('rejects duplicate slugs at database level', async () => {
    await createOrg();
    await expect(createOrg({ name: 'Other' })).rejects.toMatchObject({ code: 11000 });
  });

  it('prevents duplicate slugs under concurrent creation', async () => {
    const results = await Promise.allSettled([createOrg(), createOrg()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(await Organization.countDocuments()).toBe(1);
  });

  it('slug is immutable via document save', async () => {
    const org = await createOrg();
    org.slug = 'changed-slug';
    await org.save();
    const fresh = await Organization.findById(org._id);
    expect(fresh?.slug).toBe('city-hospital');
  });

  it('slug mutation via query update is rejected', async () => {
    const org = await createOrg();
    await expect(
      Organization.updateOne({ _id: org._id }, { $set: { slug: 'new-slug' } }),
    ).rejects.toThrow(/immutable/i);
    await expect(
      Organization.findOneAndUpdate({ _id: org._id }, { slug: 'new-slug' }),
    ).rejects.toThrow(/immutable/i);
  });
});
