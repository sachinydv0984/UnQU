import { describe, expect, it } from 'vitest';
import { hashPassword, isPasswordHash, verifyPassword } from '../src/lib/password.js';

describe('password hashing (scrypt)', () => {
  it('produces a self-describing hash, not plaintext', () => {
    const hash = hashPassword('correct horse battery staple');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(hash).not.toContain('correct horse');
    expect(isPasswordHash(hash)).toBe(true);
  });

  it('verifies the correct password', () => {
    const hash = hashPassword('s3cret!');
    expect(verifyPassword('s3cret!', hash)).toBe(true);
  });

  it('rejects a wrong password', () => {
    const hash = hashPassword('s3cret!');
    expect(verifyPassword('wrong', hash)).toBe(false);
  });

  it('produces different hashes for the same password (random salt)', () => {
    expect(hashPassword('same')).not.toBe(hashPassword('same'));
  });

  it('rejects malformed stored hashes without throwing', () => {
    expect(verifyPassword('x', 'not-a-hash')).toBe(false);
    expect(verifyPassword('x', 'scrypt$1$2$3$')).toBe(false);
  });

  it('rejects empty passwords', () => {
    expect(() => hashPassword('')).toThrow();
  });
});
