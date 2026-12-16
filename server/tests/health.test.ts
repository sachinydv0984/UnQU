import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { connectTestDb, disconnectTestDb } from './helpers/db.js';

describe('GET /api/v1/health', () => {
  it('returns 200 with success envelope', async () => {
    const res = await request(createApp()).get('/api/v1/health');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe('ok');
    expect(res.body.data).toHaveProperty('uptime');
    expect(res.body.data).toHaveProperty('db');
  });
});

describe('GET /api/v1/health/ready (UNQU-1001)', () => {
  it('returns 503 SERVICE_UNAVAILABLE while MongoDB is not connected', async () => {
    const res = await request(createApp()).get('/api/v1/health/ready');
    expect(res.status).toBe(503);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
  });

  describe('with database connected', () => {
    beforeAll(connectTestDb);
    afterAll(disconnectTestDb);

    it('returns 200 ready when MongoDB is connected', async () => {
      const res = await request(createApp()).get('/api/v1/health/ready');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toEqual({ status: 'ready', db: 'connected' });
    });

    it('liveness stays 200 regardless of db state', async () => {
      const res = await request(createApp()).get('/api/v1/health');
      expect(res.status).toBe(200);
      expect(res.body.data.db).toBe('connected');
    });
  });
});

describe('unknown routes', () => {
  it('returns 404 NOT_FOUND envelope', async () => {
    const res = await request(createApp()).get('/api/v1/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      success: false,
      error: { code: 'NOT_FOUND', message: 'Route not found' },
    });
  });
});
