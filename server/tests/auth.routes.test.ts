import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { config } from '../src/config/index.js';
import { User } from '../src/models/user.model.js';
import { Organization } from '../src/models/organization.model.js';
import { Membership } from '../src/models/membership.model.js';
import { hashPassword } from '../src/lib/password.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

let app: Express;
let seq = 0;
const nextEmail = () => `rt${++seq}@example.com`;

const registerBody = (overrides: Record<string, unknown> = {}) => ({
  name: 'Route User',
  email: nextEmail(),
  password: 'password-123',
  ...overrides,
});

async function registerViaApi(body: Record<string, unknown> = {}) {
  const res = await request(app).post('/api/v1/auth/register').send(registerBody(body));
  return res;
}

async function loginViaApi(email: string, password: string) {
  return request(app).post('/api/v1/auth/login').send({ email, password });
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

function signRaw(payload: Record<string, unknown>, options: jwt.SignOptions = {}) {
  return jwt.sign(payload, config.JWT_SECRET, {
    algorithm: 'HS256',
    issuer: config.JWT_ISSUER,
    audience: config.JWT_AUDIENCE,
    ...options,
  });
}

describe('auth routes (integration)', () => {
  beforeAll(async () => {
    await connectTestDb();
    app = createApp();
  });
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  describe('POST /api/v1/auth/register', () => {
    it('creates a user and returns 201 without secrets', async () => {
      const res = await registerViaApi();
      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.user.email).toMatch(/@example\.com$/);
      expect(res.body.data.user.status).toBe('active');
      expect(JSON.stringify(res.body)).not.toContain('passwordHash');
      expect(res.body.data.user.passwordHash).toBeUndefined();
    });

    it('normalizes email to lowercase', async () => {
      const res = await registerViaApi({ email: 'UPPER@Example.COM' });
      expect(res.status).toBe(201);
      expect(res.body.data.user.email).toBe('upper@example.com');
    });

    it('rejects missing/invalid fields with 400 VALIDATION_ERROR', async () => {
      for (const body of [
        {},
        { name: 'X' },
        registerBody({ email: 'not-an-email' }),
        registerBody({ password: 'short' }),
        registerBody({ name: '' }),
      ]) {
        const res = await request(app).post('/api/v1/auth/register').send(body);
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
      }
    });

    it('rejects mass-assignment of protected fields', async () => {
      for (const extra of [
        { status: 'suspended' },
        { role: 'ORG_ADMIN' },
        { isAdmin: true },
        { organizationId: '507f1f77bcf86cd799439011' },
      ]) {
        const res = await registerViaApi(extra);
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
      }
      expect(await User.countDocuments()).toBe(0);
    });

    it('rejects duplicate normalized email with 409 EMAIL_TAKEN', async () => {
      await registerViaApi({ email: 'Dup@Example.com' });
      const res = await registerViaApi({ email: 'dup@example.com' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('EMAIL_TAKEN');
      expect(await User.countDocuments()).toBe(1);
    });

    it('handles concurrent duplicate registrations safely', async () => {
      const email = nextEmail();
      const results = await Promise.all([
        registerViaApi({ email }),
        registerViaApi({ email }),
      ]);
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([201, 409]);
      expect(await User.countDocuments()).toBe(1);
    });

    it('bootstraps organization + ORG_ADMIN membership when requested', async () => {
      const res = await registerViaApi({
        organization: { name: 'Bootstrap Org', slug: 'bootstrap-org' },
      });
      expect(res.status).toBe(201);
      expect(res.body.data.organization.slug).toBe('bootstrap-org');
      expect(res.body.data.membership.role).toBe('ORG_ADMIN');
      expect(JSON.stringify(res.body)).not.toContain('adminOpsVersion');
      expect(await Organization.countDocuments()).toBe(1);
      expect(await Membership.countDocuments()).toBe(1);
    });

    it('rejects invalid/reserved org slugs at validation', async () => {
      for (const slug of ['Invalid Slug', 'admin', 'a'.repeat(0) || '-bad-']) {
        const res = await registerViaApi({ organization: { name: 'O', slug } });
        expect(res.status).toBe(400);
      }
    });
  });

  describe('POST /api/v1/auth/login', () => {
    it('returns a signed access token for valid credentials', async () => {
      const email = nextEmail();
      await registerViaApi({ email });
      const res = await loginViaApi(email.toUpperCase(), 'password-123');
      expect(res.status).toBe(200);
      expect(res.body.data.accessToken).toBeTruthy();
      expect(res.body.data.user.email).toBe(email);
      expect(JSON.stringify(res.body)).not.toContain('passwordHash');
    });

    it('returns identical 401 for wrong password and unknown email', async () => {
      const email = nextEmail();
      await registerViaApi({ email });

      const wrong = await loginViaApi(email, 'wrong-password');
      const unknown = await loginViaApi(nextEmail(), 'password-123');

      expect(wrong.status).toBe(401);
      expect(unknown.status).toBe(401);
      expect(wrong.body).toEqual(unknown.body);
      expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    });

    it('rejects suspended accounts', async () => {
      const email = nextEmail();
      const reg = await registerViaApi({ email });
      await User.updateOne({ _id: reg.body.data.user.id }, { $set: { status: 'suspended' } });

      const res = await loginViaApi(email, 'password-123');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    });

    it('rejects malformed bodies', async () => {
      const res = await request(app).post('/api/v1/auth/login').send({ email: 'x' });
      expect(res.status).toBe(400);
    });
  });

  describe('GET /api/v1/auth/me (protected)', () => {
    it('rejects missing and malformed Authorization headers', async () => {
      expect((await request(app).get('/api/v1/auth/me')).status).toBe(401);
      expect((await request(app).get('/api/v1/auth/me').set('Authorization', 'Token abc')).status).toBe(401);
      expect((await request(app).get('/api/v1/auth/me').set('Authorization', 'Bearer')).status).toBe(401);
      expect((await request(app).get('/api/v1/auth/me').set('Authorization', 'Bearer not-a-jwt')).status).toBe(401);
    });

    it('returns global identity + memberships for a valid token (UNQU-711)', async () => {
      const email = nextEmail();
      await registerViaApi({
        email,
        organization: { name: 'Org', slug: `org-${seq}` },
      });
      const login = await loginViaApi(email, 'password-123');
      const res = await request(app)
        .get('/api/v1/auth/me')
        .set(bearer(login.body.data.accessToken));

      expect(res.status).toBe(200);
      expect(res.body.data.user.email).toBe(email);
      // The user object itself still carries NO org claims — roles live only
      // in the explicit memberships list added by UNQU-711.
      expect(res.body.data.user.role).toBeUndefined();
      expect(res.body.data.user.organizationId).toBeUndefined();
      expect(res.body.data.memberships).toHaveLength(1);
      expect(res.body.data.memberships[0].role).toBe('ORG_ADMIN');
      expect(res.body.data.memberships[0].status).toBe('active');
    });

    it('rejects expired tokens', async () => {
      const user = await User.create({
        name: 'T', email: nextEmail(), passwordHash: hashPassword('password-123'),
      });
      const token = signRaw({
        sub: String(user._id),
        av: 0,
        exp: Math.floor(Date.now() / 1000) - 10,
      });
      const res = await request(app).get('/api/v1/auth/me').set(bearer(token));
      expect(res.status).toBe(401);
    });

    it('rejects tampered and wrong-secret tokens', async () => {
      const user = await User.create({
        name: 'T', email: nextEmail(), passwordHash: hashPassword('password-123'),
      });
      const good = signRaw({ sub: String(user._id), av: 0 });
      const [h, p, s] = good.split('.');
      const tampered = `${h}.${p}x.${s}`;
      const wrongSecret = jwt.sign(
        { sub: String(user._id), av: 0 },
        'a-completely-different-secret-of-32+chars!',
        { algorithm: 'HS256', issuer: config.JWT_ISSUER, audience: config.JWT_AUDIENCE, expiresIn: '5m' },
      );

      for (const token of [tampered, wrongSecret]) {
        const res = await request(app).get('/api/v1/auth/me').set(bearer(token));
        expect(res.status).toBe(401);
      }
    });

    it('rejects wrong issuer, wrong audience and non-HS256 algorithms', async () => {
      const user = await User.create({
        name: 'T', email: nextEmail(), passwordHash: hashPassword('password-123'),
      });
      const sub = String(user._id);

      const wrongIss = signRaw({ sub, av: 0 }, { issuer: 'evil' });
      const wrongAud = signRaw({ sub, av: 0 }, { audience: 'evil' });
      const hs384 = jwt.sign({ sub, av: 0 }, config.JWT_SECRET, {
        algorithm: 'HS384',
        issuer: config.JWT_ISSUER,
        audience: config.JWT_AUDIENCE,
        expiresIn: '5m',
      });
      const algNone = jwt.sign({ sub, av: 0 }, '', {
        algorithm: 'none',
        issuer: config.JWT_ISSUER,
        audience: config.JWT_AUDIENCE,
      } as jwt.SignOptions);

      for (const token of [wrongIss, wrongAud, hs384, algNone]) {
        const res = await request(app).get('/api/v1/auth/me').set(bearer(token));
        expect(res.status).toBe(401);
      }
    });

    it('rejects tokens with missing/invalid claims', async () => {
      const user = await User.create({
        name: 'T', email: nextEmail(), passwordHash: hashPassword('password-123'),
      });
      // no `av` claim
      const noAv = signRaw({ sub: String(user._id) });
      // sub not a valid ObjectId
      const badSub = signRaw({ sub: 'not-an-objectid', av: 0 });
      // nonexistent user
      const ghost = signRaw({ sub: '507f1f77bcf86cd799439011', av: 0 });

      for (const token of [noAv, badSub, ghost]) {
        const res = await request(app).get('/api/v1/auth/me').set(bearer(token));
        expect(res.status).toBe(401);
      }
    });

    it('rejects suspended users even with a previously valid token', async () => {
      const email = nextEmail();
      await registerViaApi({ email });
      const login = await loginViaApi(email, 'password-123');
      const token = login.body.data.accessToken;

      // Token works before suspension
      expect((await request(app).get('/api/v1/auth/me').set(bearer(token))).status).toBe(200);

      await User.updateOne({ email }, { $set: { status: 'suspended' } });
      const res = await request(app).get('/api/v1/auth/me').set(bearer(token));
      expect(res.status).toBe(401);
    });

    it('rejects deleted users', async () => {
      const email = nextEmail();
      await registerViaApi({ email });
      const login = await loginViaApi(email, 'password-123');
      const token = login.body.data.accessToken;

      await User.deleteOne({ email });
      const res = await request(app).get('/api/v1/auth/me').set(bearer(token));
      expect(res.status).toBe(401);
    });

    it('rejects tokens after authVersion increment (password-change invalidation)', async () => {
      const email = nextEmail();
      await registerViaApi({ email });
      const login = await loginViaApi(email, 'password-123');
      const token = login.body.data.accessToken;

      await User.updateOne({ email }, { $inc: { authVersion: 1 } });
      const res = await request(app).get('/api/v1/auth/me').set(bearer(token));
      expect(res.status).toBe(401);

      // A fresh login issues a token with the new authVersion
      const relogin = await loginViaApi(email, 'password-123');
      const ok = await request(app)
        .get('/api/v1/auth/me')
        .set(bearer(relogin.body.data.accessToken));
      expect(ok.status).toBe(200);
    });
  });
});
