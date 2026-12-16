import { Types } from 'mongoose';
import { HttpError } from '../middleware/errorHandler.js';
import { tenantOrgFilter } from '../lib/tenantScope.js';
import type { TenantContext } from '../middleware/tenantContext.js';
import { Event, type EventStatus } from '../models/event.model.js';
import { Organization } from '../models/organization.model.js';
import type { CreateEventInput, UpdateEventInput } from '../schemas/event.schema.js';

/**
 * Event operations (UNQU-302). Scope comes exclusively from the verified
 * `req.tenant` — `organizationId` is server-set at creation and immutable
 * thereafter (DATABASE_DESIGN / BR-T01/BR-T02).
 *
 * Lifecycle (WORKFLOW_LIFECYCLES §4): draft → active → archived.
 * Lifecycle transitions use status-guarded atomic updates so concurrent
 * activate/archive requests can't double-transition. BR-EVT-02 (archive
 * requires zero non-terminal tickets) is DEFERRED until tickets exist
 * (UNQU-401+) — there is currently nothing that can strand.
 */

const notFound = () => new HttpError(404, 'EVENT_NOT_FOUND', 'Event not found');

export async function listEvents(tenant: TenantContext, status?: EventStatus) {
  return Event.find({
    ...tenantOrgFilter(tenant),
    ...(status ? { status } : {}),
  }).sort({ createdAt: -1 });
}

export async function getEvent(tenant: TenantContext, eventId: Types.ObjectId | string) {
  const event = await Event.findOne({
    _id: eventId,
    ...tenantOrgFilter(tenant),
  });
  if (!event) throw notFound();
  return event;
}

export async function createEvent(tenant: TenantContext, input: CreateEventInput) {
  // tokenPrefix default: org settings override → 'EVT' fallback (DATABASE_DESIGN).
  const organization = await Organization.findById(tenant.organizationId)
    .select('settings')
    .lean();
  const orgDefault = organization?.settings?.tokenPrefix;
  const tokenPrefix =
    input.tokenPrefix ??
    (typeof orgDefault === 'string' && /^[A-Za-z0-9]{2,8}$/.test(orgDefault)
      ? orgDefault.toUpperCase()
      : 'EVT');

  return Event.create({
    ...input,
    organizationId: tenant.organizationId,
    tokenPrefix,
    status: 'draft',
  });
}

export async function updateEvent(
  tenant: TenantContext,
  eventId: Types.ObjectId | string,
  input: UpdateEventInput,
) {
  // Status is lifecycle-only — never settable via PATCH (strict schema also
  // rejects the key). organizationId is schema-immutable.
  const event = await Event.findOneAndUpdate(
    { _id: eventId, ...tenantOrgFilter(tenant) },
    { $set: input },
    { new: true, runValidators: true },
  );
  if (!event) throw notFound();
  return event;
}

async function transition(
  tenant: TenantContext,
  eventId: Types.ObjectId | string,
  from: EventStatus,
  to: EventStatus,
) {
  // Status-guarded atomic update: concurrent transitions can't both win;
  // the loser re-reads and either sees the target state (idempotent) or 409s.
  const updated = await Event.findOneAndUpdate(
    { _id: eventId, ...tenantOrgFilter(tenant), status: from },
    { $set: { status: to } },
    { new: true },
  );
  if (updated) return updated;

  const current = await Event.findOne({ _id: eventId, ...tenantOrgFilter(tenant) });
  if (!current) throw notFound();
  if (current.status === to) return current; // idempotent repeat
  throw new HttpError(409, 'EVENT_INVALID_TRANSITION', `Cannot transition event from ${current.status} to ${to}`);
}

export function activateEvent(tenant: TenantContext, eventId: Types.ObjectId | string) {
  return transition(tenant, eventId, 'draft', 'active');
}

export function archiveEvent(tenant: TenantContext, eventId: Types.ObjectId | string) {
  return transition(tenant, eventId, 'active', 'archived');
}
