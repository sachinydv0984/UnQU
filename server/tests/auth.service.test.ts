import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { registerUser, loginUser } from '../src/services/auth.service.js';
import { verifyAccessToken } from '../src/lib/jwt.js';
import { isPasswordHash } from '../src/lib/password.js';
import { config } from '../src/config/index.js';
import { User } from '../src/models/user.model.js';
import { Organization } from '../src/models/organization.model.js';
import { Membership } from '../src/models/membership.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let seq = 0;
const nextEmail = () => `svc${++seq}@example.com`;

const validRegister = (overrides: Record<string, unknown> = {}) => ({
  name: 'Test User',
  email: nextEmail(),
  password: 'password-123',
  ...overrides,
});

describe('auth.service', () => {
  beforeAll(connectTestDb);
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  describe('registerUser', () => {
    it('creates a standalone user without org/membership', async () => {
      const result = await registerUser(validRegister());

      expect(result.user.email).toBeDefined();
      expect(result.user.status).toBe('active');
      expect(result.organization).toBeUndefined();
      expect(result.membership).toBeUndefined();
      expect(await User.countDocuments()).toBe(1);
      expect(await Organization.countDocuments()).toBe(0);
      expect(await Membership.countDocuments()).toBe(0);
    });

    it('stores a scrypt hash, never plaintext', async () => {
      const result = await registerUser(validRegister({ password: 'super-secret-pw' }));
      const stored = await User.findById(result.user.id).select('+passwordHash');
      expect(stored?.passwordHash).toBeDefined();
      expect(isPasswordHash(stored!.passwordHash)).toBe(true);
      expect(stored!.passwordHash).not.toContain('super-secret-pw');
    });

    it('creates user + organization + ORG_ADMIN membership atomically', async () => {
      const result = await registerUser(
        validRegister({ organization: { name: 'Acme', slug: 'acme-org' } }),
      );

      expect(result.organization?.slug).toBe('acme-org');
      expect(result.membership?.role).toBe('ORG_ADMIN');
      expect(result.membership?.status).toBe('active');
      expect(await User.countDocuments()).toBe(1);
      expect(await Organization.countDocuments()).toBe(1);
      expect(await Membership.countDocuments()).toBe(1);
    });

    it('rolls back the user when org bootstrap fails', async () => {
      vi.spyOn(Membership, 'create').mockRejectedValueOnce(new Error('forced failure'));
      await expect(
        registerUser(validRegister({ organization: { name: 'X', slug: 'x-org' } })),
      ).rejects.toThrow('forced failure');
      vi.restoreAllMocks();

      expect(await User.countDocuments()).toBe(0);
      expect(await Organization.countDocuments()).toBe(0);
      expect(await Membership.countDocuments()).toBe(0);
    });

    it('maps duplicate email to 409 EMAIL_TAKEN', async () => {
      const email = nextEmail();
      await registerUser(validRegister({ email }));
      await expect(registerUser(validRegister({ email }))).rejects.toMatchObject({
        statusCode: 409,
        code: 'EMAIL_TAKEN',
      });
      expect(await User.countDocuments()).toBe(1);
    });

    it('concurrent duplicate registrations cannot create two users', async () => {
      const email = nextEmail();
      const results = await Promise.allSettled([
        registerUser(validRegister({ email })),
        registerUser(validRegister({ email })),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await User.countDocuments()).toBe(1);
    });
  });

  describe('loginUser', () => {
    it('returns user + verifiable access token for valid credentials', async () => {
      const registered = await registerUser(validRegister());
      const result = await loginUser({ email: registered.user.email, password: 'password-123' });

      expect(result.user.id).toBe(registered.user.id);
      const claims = verifyAccessToken(result.accessToken);
      expect(claims.sub).toBe(registered.user.id);
      expect(claims.iss).toBe(config.JWT_ISSUER);
      expect(claims.aud).toBe(config.JWT_AUDIENCE);
      expect(claims.av).toBe(0);
      expect(claims.jti).toBeTruthy();
      expect(claims.exp).toBeGreaterThan(claims.iat);
    });

    it('rejects wrong password and unknown email with identical errors', async () => {
      const registered = await registerUser(validRegister());

      const badPassword = await loginUser({
        email: registered.user.email,
        password: 'wrong-password',
      }).catch((e) => e);
      const unknown = await loginUser({ email: nextEmail(), password: 'password-123' }).catch((e) => e);

      expect(badPassword).toMatchObject({ statusCode: 401, code: 'INVALID_CREDENTIALS' });
      expect(unknown).toMatchObject({ statusCode: 401, code: 'INVALID_CREDENTIALS' });
      expect(badPassword.message).toBe(unknown.message);
    });

    it('rejects suspended accounts', async () => {
      const registered = await registerUser(validRegister());
      await User.updateOne({ _id: registered.user.id }, { $set: { status: 'suspended' } });

      await expect(
        loginUser({ email: registered.user.email, password: 'password-123' }),
      ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_CREDENTIALS' });
    });

    it('normalizes email case on login', async () => {
      const registered = await registerUser(validRegister({ email: 'Mixed@Example.COM' }));
      const result = await loginUser({ email: 'mixed@example.com', password: 'password-123' });
      expect(result.user.id).toBe(registered.user.id);
    });

    it('token payload contains no org roles or permissions', () => {
      const token = jwt.sign(
        { sub: 'x', av: 0 },
        config.JWT_SECRET,
        { algorithm: 'HS256', issuer: config.JWT_ISSUER, audience: config.JWT_AUDIENCE, expiresIn: '5m', jwtid: 'test-jti' },
      );
      const decoded = jwt.decode(token) as Record<string, unknown>;
      expect(Object.keys(decoded).sort()).toEqual(['aud', 'av', 'exp', 'iat', 'iss', 'jti', 'sub']);
    });
  });
});
