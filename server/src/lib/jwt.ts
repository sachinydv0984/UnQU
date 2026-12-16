import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config/index.js';

export const JWT_ALGORITHM = 'HS256' as const;

export interface AccessTokenClaims {
  sub: string;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
  jti: string;
  /** User.authVersion snapshot — invalidated on password change/compromise. */
  av: number;
}

interface SignableUser {
  id: string;
  authVersion: number;
}

export function signAccessToken(user: SignableUser): string {
  return jwt.sign(
    { sub: user.id, av: user.authVersion },
    config.JWT_SECRET,
    {
      algorithm: JWT_ALGORITHM,
      issuer: config.JWT_ISSUER,
      audience: config.JWT_AUDIENCE,
      expiresIn: config.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'],
      jwtid: randomUUID(),
    },
  );
}

/**
 * Verifies signature, algorithm, issuer, audience and expiry. Throws
 * `jsonwebtoken` errors (JsonWebTokenError / TokenExpiredError / NotBeforeError)
 * on any failure — callers map them to a generic 401.
 */
export function verifyAccessToken(token: string): AccessTokenClaims {
  const payload = jwt.verify(token, config.JWT_SECRET, {
    algorithms: [JWT_ALGORITHM],
    issuer: config.JWT_ISSUER,
    audience: config.JWT_AUDIENCE,
  });
  if (typeof payload === 'string' || typeof payload.sub !== 'string') {
    throw new jwt.JsonWebTokenError('Malformed token payload');
  }
  return payload as AccessTokenClaims;
}
