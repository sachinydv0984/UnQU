import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

// Low limits injected via createApp options — independent of env config.
const app: Express = createApp({
  rateLimits: { windowMs: 60_000, loginMax: 3, registerMax: 2 },
});

const loginBody = { email: 'someone@example.com', password: 'password-123' };

describe('auth rate limiting', () => {
  beforeAll(connectTestDb);
  beforeEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('limits login attempts and returns envelope 429', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await request(app).post('/api/v1/auth/login').send(loginBody);
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 3)).toEqual([401, 401, 401]);
    expect(statuses[3]).toBe(429);

    const limited = await request(app).post('/api/v1/auth/login').send(loginBody);
    expect(limited.status).toBe(429);
    expect(limited.body.success).toBe(false);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
  });

  it('limits registration attempts independently of login', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await request(app).post('/api/v1/auth/register').send({
        name: 'X',
        email: `rl${i}@example.com`,
        password: 'password-123',
      });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 2)).toEqual([201, 201]);
    expect(statuses[2]).toBe(429);
  });

  it('does not rate-limit unrelated routes', async () => {
    for (let i = 0; i < 6; i++) {
      const res = await request(app).get('/api/v1/health');
      expect(res.status).toBe(200);
    }
  });

  it('window resets after expiry', async () => {
    const shortApp: Express = createApp({
      rateLimits: { windowMs: 300, loginMax: 1, registerMax: 1 },
    });
    await request(shortApp).post('/api/v1/auth/login').send(loginBody);
    const blocked = await request(shortApp).post('/api/v1/auth/login').send(loginBody);
    expect(blocked.status).toBe(429);

    await new Promise((r) => setTimeout(r, 400));
    const allowed = await request(shortApp).post('/api/v1/auth/login').send(loginBody);
    expect(allowed.status).not.toBe(429);
  });
});
