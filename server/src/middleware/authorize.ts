import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { sendError } from '../lib/apiResponse.js';
import { hasPermission, type Permission } from '../lib/permissions.js';

/**
 * Permission-based authorization (UNQU-205). Requires `requireAuth` and
 * `tenantContext` to have run — the permission is resolved from the verified
 * `req.tenant.role` (live membership row), never from client input.
 *
 * Default-deny: missing tenant context or an unmapped permission yields 403.
 */
export function requirePermission(permission: Permission): RequestHandler {
  // Named for router introspection (route-coverage tests assert this chain).
  return function requirePermissionGuard(req: Request, res: Response, next: NextFunction): void {
    const role = req.tenant?.role;
    if (!req.tenant || !hasPermission(role, permission)) {
      sendError(res, 403, 'FORBIDDEN', 'Insufficient permissions');
      return;
    }
    next();
  };
}
