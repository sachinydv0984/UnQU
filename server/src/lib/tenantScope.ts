import type { Types } from 'mongoose';

/**
 * Tenant-scoped query convention (UNQU-205, DATABASE_SCHEMA §5).
 *
 * Every query against an organization-owned collection MUST include the
 * verified tenant filter — spread it into the filter of finds, updates,
 * deletes, and aggregation `$match` stages. The `organizationId` value comes
 * ONLY from `req.tenant` (server-verified membership), never from client
 * input.
 *
 * ```ts
 * await Ticket.find({ ...tenantOrgFilter(req.tenant), status: 'waiting' });
 * await Ticket.updateOne({ _id: id, ...tenantOrgFilter(req.tenant) }, {...});
 * ```
 */
export function tenantOrgFilter(tenant: { organizationId: Types.ObjectId }): { organizationId: Types.ObjectId } {
  return { organizationId: tenant.organizationId };
}
