import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { Types } from 'mongoose';
import { sendError } from '../lib/apiResponse.js';
import { HttpError } from './errorHandler.js';
import { Membership, type MembershipRole } from '../models/membership.model.js';
import { Organization } from '../models/organization.model.js';

/**
 * Trusted, server-verified tenant context (UNQU-205, SYSTEM_ARCHITECTURE §4.1).
 * Populated ONLY by `tenantContext` middleware — services must treat it as
 * the sole source of organization scope.
 */
export interface TenantContext {
  userId: Types.ObjectId;
  organizationId: Types.ObjectId;
  role: MembershipRole;
}

declare module 'express-serve-static-core' {
  interface Request {
    tenant?: TenantContext;
  }
}

const orgNotFound = () =>
  new HttpError(404, 'ORGANIZATION_NOT_FOUND', 'Organization not found');

/**
 * Shared tenant verification (UNQU-207 refactor for UNQU-302 parent-resource
 * resolution): given an already-resolved organizationId, load the org,
 * require an ACTIVE membership for the authenticated user, require the org
 * to be active, and return the trusted TenantContext. `notFound` shapes the
 * denial so parent-resource routes can return their own non-enumerating 404.
 */
async function assertTenantAccess(
  req: Request,
  organizationId: Types.ObjectId,
  notFound: () => HttpError,
): Promise<TenantContext> {
  const organization = await Organization.findById(organizationId);
  if (!organization) throw notFound();

  const membership = await Membership.findOne({
    organizationId,
    userId: req.user!.id,
    status: 'active',
  });
  if (!membership) throw notFound();

  if (organization.status !== 'active') {
    throw new HttpError(403, 'ORGANIZATION_SUSPENDED', 'Organization is not active');
  }

  return { userId: req.user!.id, organizationId, role: membership.role };
}

/**
 * Collects client-supplied organization identifiers that could conflict with
 * the authoritative route param. Any present value that differs is rejected —
 * clients may hint at a tenant but can never override or contradict the
 * verified route target.
 */
function conflictingOrgIds(req: Request, authoritative: string): string[] {
  const candidates: string[] = [];
  const header = req.headers['x-organization-id'];
  if (typeof header === 'string' && header) candidates.push(header);
  const sources: unknown[] = [req.query?.organizationId, (req.body as Record<string, unknown> | undefined)?.organizationId];
  for (const value of sources) {
    if (typeof value === 'string' && value) candidates.push(value);
  }
  // Normalize ObjectId hex case — 'AB…' and 'ab…' are the same identifier.
  const normalize = (v: string) => {
    try {
      return new Types.ObjectId(v).toString();
    } catch {
      return v;
    }
  };
  const target = normalize(authoritative);
  return candidates.filter((c) => normalize(c) !== target);
}

/**
 * Tenant-context middleware factory (UNQU-205).
 *
 * Lifecycle: authenticated user (requireAuth must run first) → read the
 * organization identifier from the named route param → reject conflicting
 * client-supplied org IDs → load Organization → verify an ACTIVE membership
 * for (userId, organizationId) → verify org is active → attach `req.tenant`.
 *
 * Denial semantics (non-enumerating):
 * - org missing OR no active membership (incl. invited/removed) → identical
 *   404 ORGANIZATION_NOT_FOUND.
 * - active member of a suspended org → 403 ORGANIZATION_SUSPENDED.
 * - conflicting client org identifiers → 400 TENANT_MISMATCH.
 *
 * `param` defaults to 'orgId'; parent-resource resolution (eventId → org)
 * is the documented extension point for UNQU-206.
 */
export function createTenantContext(param = 'orgId'): RequestHandler {
  // Named for router introspection (route-coverage tests assert this chain).
  return async function tenantContextGuard(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        sendError(res, 401, 'UNAUTHENTICATED', 'Authentication required');
        return;
      }

      const rawOrgId = req.params[param];
      if (typeof rawOrgId !== 'string' || !Types.ObjectId.isValid(rawOrgId)) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid organization identifier');
      }

      const organizationId = new Types.ObjectId(rawOrgId);
      if (conflictingOrgIds(req, rawOrgId).length > 0) {
        throw new HttpError(400, 'TENANT_MISMATCH', 'Conflicting organization identifiers');
      }

      req.tenant = await assertTenantAccess(req, organizationId, orgNotFound);
      next();
    } catch (err) {
      next(err);
    }
  };
}

export const tenantContext = createTenantContext();

export interface ParentTenantOptions {
  /** Route param holding the child resource id (e.g. 'eventId'). */
  param: string;
  /** Resolve the resource's owning organizationId; null → resource 404. */
  resolveOrgId: (resourceId: Types.ObjectId) => Promise<Types.ObjectId | null>;
  /** Non-enumerating 404 used for BOTH missing resource and denied access. */
  notFoundCode: string;
  notFoundMessage: string;
}

/**
 * Parent-resource tenant resolution (UNQU-302; the documented extension
 * point from SYSTEM_ARCHITECTURE §4.1). For routes like `/events/:eventId`
 * where no `:orgId` param exists: resolve the resource's owning org from the
 * DB, then run the SAME org+membership+suspension verification as
 * `tenantContext`. A resource that doesn't exist OR belongs to an org the
 * user can't access yields the identical 404 — no existence leak.
 *
 * Client-supplied org hints (header/query/body `organizationId`) are still
 * conflict-checked against the RESOLVED org id.
 */
export function createParentTenantContext(options: ParentTenantOptions): RequestHandler {
  const notFound = () =>
    new HttpError(404, options.notFoundCode, options.notFoundMessage);
  // Named for router introspection (route-coverage tests assert this chain).
  return async function parentTenantContextGuard(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        sendError(res, 401, 'UNAUTHENTICATED', 'Authentication required');
        return;
      }

      const rawId = req.params[options.param];
      if (typeof rawId !== 'string' || !Types.ObjectId.isValid(rawId)) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid resource identifier');
      }

      const organizationId = await options.resolveOrgId(new Types.ObjectId(rawId));
      if (!organizationId) throw notFound();

      if (conflictingOrgIds(req, organizationId.toString()).length > 0) {
        throw new HttpError(400, 'TENANT_MISMATCH', 'Conflicting organization identifiers');
      }

      req.tenant = await assertTenantAccess(req, organizationId, notFound);
      next();
    } catch (err) {
      next(err);
    }
  };
}
