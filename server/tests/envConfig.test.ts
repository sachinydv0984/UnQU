import { describe, expect, it } from 'vitest';
import { parseEnv } from '../src/config/index.js';

const VALID = {
  NODE_ENV: 'development',
  MONGODB_URI: 'mongodb://127.0.0.1:27017/unqu',
  JWT_SECRET: 'a-real-secret-with-at-least-32-characters!!',
};

const PROD = {
  ...VALID,
  NODE_ENV: 'production',
  CLIENT_URL: 'https://app.example.com',
};

describe('parseEnv (UNQU-1001)', () => {
  it('accepts a minimal valid development env and applies defaults', () => {
    const r = parseEnv({ ...VALID });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.CLIENT_URL).toBe('http://localhost:5173');
      expect(r.data.PORT).toBe(4000);
    }
  });

  it('rejects missing MONGODB_URI', () => {
    const { MONGODB_URI: _omit, ...rest } = VALID;
    const r = parseEnv(rest);
    expect(r.success).toBe(false);
    if (!r.success) expect(r.issues.join(' ')).toContain('MONGODB_URI');
  });

  it('rejects missing or short JWT_SECRET', () => {
    expect(parseEnv({ ...VALID, JWT_SECRET: undefined }).success).toBe(false);
    expect(parseEnv({ ...VALID, JWT_SECRET: 'short' }).success).toBe(false);
  });

  it('rejects invalid NODE_ENV / PORT / LOG_LEVEL values', () => {
    expect(parseEnv({ ...VALID, NODE_ENV: 'prod' }).success).toBe(false);
    expect(parseEnv({ ...VALID, PORT: 'abc' }).success).toBe(false);
    expect(parseEnv({ ...VALID, LOG_LEVEL: 'verbose' }).success).toBe(false);
  });

  it('production rejects missing CLIENT_URL (no silent localhost default)', () => {
    const { CLIENT_URL: _omit, ...rest } = PROD;
    const r = parseEnv(rest);
    expect(r.success).toBe(false);
    if (!r.success) expect(r.issues.join(' ')).toContain('CLIENT_URL');
  });

  it('production rejects empty CLIENT_URL', () => {
    const r = parseEnv({ ...PROD, CLIENT_URL: '   ' });
    // empty string fails URL validation before the explicit-set check
    expect(r.success).toBe(false);
  });

  it('production rejects placeholder JWT_SECRET', () => {
    for (const secret of [
      'change-me-to-a-long-random-string',
      'your-secret-key-here-0123456789abcdef',
      'example-secret-that-is-long-enough-0123',
    ]) {
      const r = parseEnv({ ...PROD, JWT_SECRET: secret });
      expect(r.success).toBe(false);
      if (!r.success) expect(r.issues.join(' ')).toContain('JWT_SECRET');
    }
  });

  it('production accepts explicit CLIENT_URL and real secret', () => {
    const r = parseEnv({ ...PROD });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.NODE_ENV).toBe('production');
      expect(r.data.CLIENT_URL).toBe('https://app.example.com');
    }
  });

  it('development allows placeholder-looking secrets (non-production)', () => {
    const r = parseEnv({
      ...VALID,
      JWT_SECRET: 'change-me-to-a-long-random-string',
    });
    expect(r.success).toBe(true);
  });
});
