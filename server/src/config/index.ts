import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  CLIENT_URL: z.string().url().default('http://localhost:5173'),
  MONGODB_URI: z.string().min(1, 'MONGODB_URI is required'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: z.string().default('15m'),
  JWT_ISSUER: z.string().min(1).default('unqu'),
  JWT_AUDIENCE: z.string().min(1).default('unqu-api'),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
  RATE_LIMIT_LOGIN_MAX: z.coerce.number().int().positive().default(10),
  RATE_LIMIT_REGISTER_MAX: z.coerce.number().int().positive().default(30),
  RATE_LIMIT_PUBLIC_MAX: z.coerce.number().int().positive().default(60),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
});

export type Config = z.infer<typeof envSchema>;
export type EnvParseResult =
  | { success: true; data: Config }
  | { success: false; issues: string[] };

const PLACEHOLDER_SECRET = /change-me|example|placeholder|your[-_ ]?(secret|key|token)/i;

/**
 * Validate raw environment variables. Pure — does not read process.env or
 * exit, so it is unit-testable. `raw` must be the unparsed env (defaults are
 * applied by the schema, so production-only checks inspect `raw` directly).
 */
export function parseEnv(raw: NodeJS.ProcessEnv): EnvParseResult {
  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      success: false,
      issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
    };
  }

  const issues: string[] = [];
  if (parsed.data.NODE_ENV === 'production') {
    // Development defaults must never silently become production values:
    // CLIENT_URL has a localhost schema default, so production requires it
    // to be set explicitly.
    if (!raw.CLIENT_URL?.trim()) {
      issues.push('CLIENT_URL: must be set explicitly when NODE_ENV=production');
    }
    if (PLACEHOLDER_SECRET.test(raw.JWT_SECRET ?? '')) {
      issues.push('JWT_SECRET: placeholder value is not allowed when NODE_ENV=production');
    }
  }
  if (issues.length > 0) return { success: false, issues };
  return { success: true, data: parsed.data };
}

const result = parseEnv(process.env);

if (!result.success) {
  // eslint-disable-next-line no-console
  console.error(
    `Invalid environment configuration:\n  - ${result.issues.join('\n  - ')}\nHint: copy server/.env.example to server/.env and verify MONGODB_URI and JWT_SECRET.`,
  );
  process.exit(1);
}

export const config = result.data;
