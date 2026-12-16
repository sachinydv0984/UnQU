import { Router } from 'express';
import {
  getOrganization,
  updateOrganization,
} from '../controllers/organization.controller.js';
import {
  acceptMyMembership,
  getMember,
  inviteMemberCtrl,
  listMembers,
  removeMember,
  updateMemberRole,
} from '../controllers/membership.controller.js';
import { createOrgEvent, listOrgEvents } from '../controllers/event.controller.js';
import { getMyCounters } from '../controllers/assignment.controller.js';
import { asyncHandler } from '../lib/asyncHandler.js';
import { requireAuth } from '../middleware/authenticate.js';
import { requirePermission } from '../middleware/authorize.js';
import { tenantContext } from '../middleware/tenantContext.js';
import { validate } from '../middleware/validate.js';
import { orgParamsSchema, updateOrganizationSchema } from '../schemas/organization.schema.js';
import {
  inviteMemberSchema,
  memberParamsSchema,
  updateMemberRoleSchema,
} from '../schemas/membership.schema.js';
import { createEventSchema, listEventsQuerySchema } from '../schemas/event.schema.js';
import { myCountersParamsSchema } from '../schemas/assignment.schema.js';

export function createOrganizationRouter(): Router {
  const router = Router();

  // Order is load-bearing: authenticate → validate → resolve+verify tenant
  // → authorize → controller. See SYSTEM_ARCHITECTURE.md §4.1.
  router.get(
    '/:orgId',
    requireAuth,
    validate(orgParamsSchema, 'params'),
    tenantContext,
    requirePermission('org:read'),
    asyncHandler(getOrganization),
  );

  router.patch(
    '/:orgId',
    requireAuth,
    validate(orgParamsSchema, 'params'),
    validate(updateOrganizationSchema),
    tenantContext,
    requirePermission('org:manage'),
    asyncHandler(updateOrganization),
  );

  // --- My counters (UNQU-505): operator's active assignments (REQ-CO-005). ---
  router.get(
    '/:orgId/my/counters',
    requireAuth,
    validate(myCountersParamsSchema, 'params'),
    tenantContext,
    requirePermission('queue:read'),
    asyncHandler(getMyCounters),
  );

  // --- Members (UNQU-206): child resources scoped by parent :orgId ---
  // The membership lookup always carries tenant.organizationId — a member
  // ID from another org resolves to 404, never data.

  // UNQU-711: self-accept of an `invited` membership. Deliberately NO
  // tenantContext — invited ≠ active, so tenant resolution would 404 first.
  // POST only; does not collide with GET/PATCH/DELETE /members/:userId.
  router.post(
    '/:orgId/members/accept',
    requireAuth,
    validate(orgParamsSchema, 'params'),
    asyncHandler(acceptMyMembership),
  );

  router.get(
    '/:orgId/members',
    requireAuth,
    validate(orgParamsSchema, 'params'),
    tenantContext,
    requirePermission('member:read'),
    asyncHandler(listMembers),
  );

  router.post(
    '/:orgId/members',
    requireAuth,
    validate(orgParamsSchema, 'params'),
    validate(inviteMemberSchema),
    tenantContext,
    requirePermission('member:manage'),
    asyncHandler(inviteMemberCtrl),
  );

  router.get(
    '/:orgId/members/:userId',
    requireAuth,
    validate(memberParamsSchema, 'params'),
    tenantContext,
    requirePermission('member:read'),
    asyncHandler(getMember),
  );

  router.patch(
    '/:orgId/members/:userId',
    requireAuth,
    validate(memberParamsSchema, 'params'),
    validate(updateMemberRoleSchema),
    tenantContext,
    requirePermission('member:manage'),
    asyncHandler(updateMemberRole),
  );

  router.delete(
    '/:orgId/members/:userId',
    requireAuth,
    validate(memberParamsSchema, 'params'),
    tenantContext,
    requirePermission('member:manage'),
    asyncHandler(removeMember),
  );

  // --- Events (UNQU-302): org-scoped collection routes. Item routes live
  // under /events/:eventId with parent-resource tenant resolution. ---

  router.get(
    '/:orgId/events',
    requireAuth,
    validate(orgParamsSchema, 'params'),
    validate(listEventsQuerySchema, 'query'),
    tenantContext,
    requirePermission('event:read'),
    asyncHandler(listOrgEvents),
  );

  router.post(
    '/:orgId/events',
    requireAuth,
    validate(orgParamsSchema, 'params'),
    validate(createEventSchema),
    tenantContext,
    requirePermission('event:manage'),
    asyncHandler(createOrgEvent),
  );

  return router;
}
