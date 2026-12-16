import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { Types } from 'mongoose';
import { sendError } from '../lib/apiResponse.js';
import { verifyAccessToken } from '../lib/jwt.js';
import { User, type UserStatus } from '../models/user.model.js';

export interface AuthUser {
  id: Types.ObjectId;
  name: string;
  email: string;
  status: UserStatus;
}

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
  }
}

const unauthorized = (res: Response) =>
  sendError(res, 401, 'UNAUTHENTICATED', 'Authentication required');

/**
 * Bearer-token authentication (UNQU-204). Verifies the JWT, then loads the
 * current User on every request so account status and `authVersion` are
 * enforced against live data — a valid signature alone never grants access.
 *
 * Scope boundary: attaches global identity only (`req.user`). Organization
 * membership, roles, and tenant context are resolved later by UNQU-205.
 */
export const requireAuth: RequestHandler = async (req: Request, res: Response, next: NextFunction) => {
  const header = req.headers.authorization;
  if (!header) {
    unauthorized(res);
    return;
  }

  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) {
    sendError(res, 401, 'UNAUTHENTICATED', 'Malformed Authorization header');
    return;
  }

  let claims;
  try {
    claims = verifyAccessToken(match[1]);
  } catch {
    unauthorized(res);
    return;
  }

  if (typeof claims.av !== 'number' || typeof claims.sub !== 'string' || !Types.ObjectId.isValid(claims.sub)) {
    unauthorized(res);
    return;
  }

  try {
    const user = await User.findById(claims.sub);
    if (!user || user.status !== 'active' || user.authVersion !== claims.av) {
      unauthorized(res);
      return;
    }
    req.user = { id: user._id, name: user.name, email: user.email, status: user.status };
    next();
  } catch (err) {
    next(err);
  }
};
