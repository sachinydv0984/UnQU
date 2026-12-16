import { rateLimit, type Options } from 'express-rate-limit';
import { sendError } from '../lib/apiResponse.js';
import { config } from '../config/index.js';

export interface AuthRateLimitOptions {
  windowMs?: number;
  loginMax?: number;
  registerMax?: number;
  publicMax?: number;
}

function buildLimiter(max: number, windowMs: number) {
  const options: Partial<Options> = {
    windowMs,
    limit: max,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, res) => {
      sendError(res, 429, 'RATE_LIMITED', 'Too many requests, please try again later');
    },
  };
  return rateLimit(options);
}

/**
 * Separate in-memory limiters for the abuse-prone auth endpoints.
 * Limits are per application instance — in multi-instance deployments a
 * shared store (e.g. Redis) is required for global enforcement.
 */
export function createAuthRateLimiters(options: AuthRateLimitOptions = {}) {
  const windowMs = options.windowMs ?? config.RATE_LIMIT_WINDOW_MS;
  return {
    loginLimiter: buildLimiter(options.loginMax ?? config.RATE_LIMIT_LOGIN_MAX, windowMs),
    registerLimiter: buildLimiter(options.registerMax ?? config.RATE_LIMIT_REGISTER_MAX, windowMs),
    publicLimiter: buildLimiter(options.publicMax ?? config.RATE_LIMIT_PUBLIC_MAX, windowMs),
  };
}
