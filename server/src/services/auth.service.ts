import mongoose from 'mongoose';
import { HttpError } from '../middleware/errorHandler.js';
import { hashPassword, verifyPassword } from '../lib/password.js';
import { signAccessToken } from '../lib/jwt.js';
import { logger } from '../lib/logger.js';
import { User } from '../models/user.model.js';
import { createOrganizationWithAdminInSession } from './organization.service.js';
import type { LoginInput, RegisterInput } from '../schemas/auth.schema.js';

function isDuplicateKey(err: unknown): err is mongoose.mongo.MongoServerError {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: number }).code === 11000
  );
}

function mapRegisterError(err: unknown): never {
  if (isDuplicateKey(err)) {
    const keyValue = (err as { keyValue?: Record<string, unknown> }).keyValue ?? {};
    if ('email' in keyValue) {
      throw new HttpError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
    }
    if ('slug' in keyValue) {
      throw new HttpError(409, 'ORGANIZATION_SLUG_TAKEN', 'Organization slug is already in use');
    }
    throw new HttpError(409, 'DUPLICATE_KEY', 'Duplicate key violation');
  }
  throw err;
}

export interface RegisteredUser {
  id: string;
  name: string;
  email: string;
  status: string;
  createdAt?: Date;
}

function toPublicUser(user: { _id: unknown; name: string; email: string; status: string; createdAt?: Date }): RegisteredUser {
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    status: user.status,
    createdAt: user.createdAt,
  };
}

/**
 * Registers a global user. When `organization` is supplied, the user, the
 * organization, and the initial ORG_ADMIN membership are created in a single
 * transaction — all commit or none do (requires a replica set, ADR-008).
 * Account status and roles are always server-controlled; client input can
 * never set them.
 */
export async function registerUser(input: RegisterInput) {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      const [user] = await User.create(
        [
          {
            name: input.name,
            email: input.email,
            passwordHash: hashPassword(input.password),
          },
        ],
        { session },
      );

      let organization;
      let membership;
      if (input.organization) {
        const created = await createOrganizationWithAdminInSession(
          {
            userId: user._id,
            name: input.organization.name,
            slug: input.organization.slug,
          },
          session,
        );
        organization = {
          id: String(created.organization._id),
          name: created.organization.name,
          slug: created.organization.slug,
          status: created.organization.status,
        };
        membership = {
          id: String(created.membership._id),
          role: created.membership.role,
          status: created.membership.status,
        };
      }

      return { user: toPublicUser(user), organization, membership };
    });
  } catch (err) {
    mapRegisterError(err);
  } finally {
    await session.endSession();
  }
}

export interface LoginResult {
  user: RegisteredUser;
  accessToken: string;
}

// Verified against for unknown emails so login timing does not reveal whether
// an account exists.
const DUMMY_HASH = hashPassword('unqu-dummy-password-never-used');

const INVALID_CREDENTIALS = () =>
  new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');

/**
 * Authenticates email+password and issues a signed access token.
 * All credential failures return the same generic 401 — no account
 * enumeration. The specific reason is logged server-side only.
 */
export async function loginUser(input: LoginInput): Promise<LoginResult> {
  const user = await User.findOne({ email: input.email.toLowerCase() }).select('+passwordHash');

  if (!user) {
    verifyPassword(input.password, DUMMY_HASH);
    logger.warn('login failed: unknown email');
    throw INVALID_CREDENTIALS();
  }

  const passwordOk = verifyPassword(input.password, user.passwordHash);
  if (!passwordOk) {
    logger.warn('login failed: bad password', { userId: String(user._id) });
    throw INVALID_CREDENTIALS();
  }

  if (user.status !== 'active') {
    logger.warn('login failed: account not active', {
      userId: String(user._id),
      status: user.status,
    });
    throw INVALID_CREDENTIALS();
  }

  return {
    user: toPublicUser(user),
    accessToken: signAccessToken({ id: String(user._id), authVersion: user.authVersion }),
  };
}
