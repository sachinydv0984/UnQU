import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { User } from '../src/models/user.model.js';
import { hashPassword } from '../src/lib/password.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

const VALID = {
  name: 'Ada Lovelace',
  email: 'Ada@Example.COM ',
  passwordHash: hashPassword('test-password-123'),
};

async function createUser(overrides: Record<string, unknown> = {}) {
  return User.create({ ...VALID, ...overrides });
}

describe('User model (real MongoDB)', () => {
  beforeAll(async () => {
    await connectTestDb();
    await User.ensureIndexes();
  });

  beforeEach(async () => {
    await clearTestDb();
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  describe('schema validation', () => {
    it('creates a valid user with defaults applied', async () => {
      const user = await createUser();
      expect(user._id).toBeDefined();
      expect(user.status).toBe('active');
      expect(user.createdAt).toBeInstanceOf(Date);
      expect(user.updatedAt).toBeInstanceOf(Date);
    });

    it('rejects missing name', async () => {
      await expect(createUser({ name: undefined })).rejects.toThrow(/name/);
    });

    it('rejects missing email', async () => {
      await expect(createUser({ email: undefined })).rejects.toThrow(/email/);
    });

    it('rejects invalid email', async () => {
      await expect(createUser({ email: 'not-an-email' })).rejects.toThrow(/email/i);
    });

    it('rejects missing passwordHash', async () => {
      await expect(createUser({ passwordHash: undefined })).rejects.toThrow(/passwordHash/);
    });

    it('rejects invalid status', async () => {
      await expect(createUser({ status: 'banned' })).rejects.toThrow(/status/i);
    });

    it('accepts suspended status explicitly', async () => {
      const user = await createUser({ status: 'suspended' });
      expect(user.status).toBe('suspended');
    });
  });

  describe('email normalization', () => {
    it('trims whitespace and lowercases email', async () => {
      const user = await createUser();
      expect(user.email).toBe('ada@example.com');
    });

    it('prevents duplicate accounts for equivalent emails', async () => {
      await createUser();
      await expect(
        createUser({ email: 'ADA@example.com' }),
      ).rejects.toMatchObject({ code: 11000 });
    });
  });

  describe('database uniqueness', () => {
    it('has a real unique index on email', async () => {
      const indexes = await User.collection.indexes();
      const emailIndex = indexes.find((i) => i.key?.email === 1);
      expect(emailIndex).toBeDefined();
      expect(emailIndex?.unique).toBe(true);
    });

    it('rejects duplicate emails at the database level', async () => {
      await createUser();
      await expect(createUser()).rejects.toMatchObject({ code: 11000 });
    });

    it('prevents duplicates under concurrent creation', async () => {
      const results = await Promise.allSettled([
        createUser(),
        createUser({ email: 'ADA@example.com' }),
        createUser({ email: 'ada@EXAMPLE.com' }),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(2);
      for (const r of rejected) {
        expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 11000 });
      }
      expect(await User.countDocuments()).toBe(1);
    });
  });

  describe('password protection', () => {
    it('does not return passwordHash on normal queries', async () => {
      const created = await createUser();
      const found = await User.findById(created._id);
      expect(found).not.toBeNull();
      expect(found?.toObject()).not.toHaveProperty('passwordHash');
    });

    it('excludes passwordHash from JSON serialization', async () => {
      const user = await createUser();
      const json = JSON.parse(JSON.stringify(user.toJSON())) as Record<string, unknown>;
      expect(json).not.toHaveProperty('passwordHash');
      expect(json).not.toHaveProperty('__v');
      expect(json).toHaveProperty('email', 'ada@example.com');
    });

    it('allows explicit opt-in via select(+passwordHash)', async () => {
      const created = await createUser();
      const found = await User.findById(created._id).select('+passwordHash');
      expect(found?.passwordHash).toMatch(/^scrypt\$/);
    });
  });

  describe('organization independence', () => {
    it('schema contains no organization or membership fields', () => {
      const paths = Object.keys(userSchemaPaths());
      for (const forbidden of ['organizationId', 'orgId', 'role', 'memberships', 'organization']) {
        expect(paths).not.toContain(forbidden);
      }
    });
  });
});

function userSchemaPaths(): Record<string, unknown> {
  return User.schema.paths;
}
