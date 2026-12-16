import mongoose, { Types, type ClientSession } from 'mongoose';
import { HttpError } from '../middleware/errorHandler.js';
import { tenantOrgFilter } from '../lib/tenantScope.js';
import type { TenantContext } from '../middleware/tenantContext.js';
import { Event } from '../models/event.model.js';
import { Workflow, type WorkflowStatus } from '../models/workflow.model.js';
import { WorkflowVersion } from '../models/workflowVersion.model.js';
import { ProcessLog } from '../models/processLog.model.js';
import type { CreateWorkflowInput, UpdateWorkflowInput } from '../schemas/workflow.schema.js';

/**
 * Workflow operations (UNQU-303). Scope derives exclusively from verified
 * `req.tenant`; `organizationId`/`eventId`/`workflowId` are server-set and
 * schema-immutable.
 *
 * Invariants enforced here:
 * - Workflow creation is atomic: Workflow + initial DRAFT WorkflowVersion v1
 *   (steps: []) commit or abort together (approved Q1, ADR-008 pattern).
 * - A-13: at most one ACTIVE workflow per event — partial unique index is the
 *   DB backstop; transitions are status-guarded atomic updates and 11000 maps
 *   to 409. No automatic deactivation.
 * - Lifecycle: draft → active → archived only; version status is independent.
 */

const notFound = () => new HttpError(404, 'WORKFLOW_NOT_FOUND', 'Workflow not found');

function isDuplicateKey(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: number }).code === 11000
  );
}

/** Verify the parent event exists AND belongs to the verified tenant org. */
async function assertEventInTenant(
  tenant: TenantContext,
  eventId: Types.ObjectId | string,
  session?: ClientSession,
) {
  const query = Event.findOne({
    _id: eventId,
    ...tenantOrgFilter(tenant),
  });
  const event = session ? await query.session(session) : await query;
  if (!event) {
    throw new HttpError(404, 'EVENT_NOT_FOUND', 'Event not found');
  }
  return event;
}

export async function listWorkflows(
  tenant: TenantContext,
  eventId: Types.ObjectId | string,
  status?: WorkflowStatus,
) {
  await assertEventInTenant(tenant, eventId);
  return Workflow.find({
    ...tenantOrgFilter(tenant),
    eventId,
    ...(status ? { status } : {}),
  }).sort({ createdAt: 1 });
}

export async function getWorkflow(tenant: TenantContext, workflowId: Types.ObjectId | string) {
  const workflow = await Workflow.findOne({
    _id: workflowId,
    ...tenantOrgFilter(tenant),
  });
  if (!workflow) throw notFound();
  return workflow;
}

export async function createWorkflow(
  tenant: TenantContext,
  eventId: Types.ObjectId | string,
  input: CreateWorkflowInput,
) {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      // Event must exist inside the verified tenant (defense-in-depth: the
      // route already resolved tenant via the event, but never trust that).
      await assertEventInTenant(tenant, eventId, session);

      const [workflow] = await Workflow.create(
        [
          {
            organizationId: tenant.organizationId,
            eventId,
            name: input.name,
            status: 'draft',
          },
        ],
        { session },
      );

      // Initial DRAFT version v1 with empty steps — required invariant.
      await WorkflowVersion.create(
        [
          {
            organizationId: tenant.organizationId,
            workflowId: workflow._id,
            versionNumber: 1,
            status: 'DRAFT',
            steps: [],
          },
        ],
        { session },
      );

      return workflow;
    });
  } catch (err) {
    if (isDuplicateKey(err)) {
      throw new HttpError(409, 'DUPLICATE_KEY', 'Duplicate key violation');
    }
    throw err;
  } finally {
    await session.endSession();
  }
}

export async function updateWorkflow(
  tenant: TenantContext,
  workflowId: Types.ObjectId | string,
  input: UpdateWorkflowInput,
) {
  // Archived workflows are immutable — the status guard is part of the write
  // filter so a concurrent archive can't be raced past.
  const workflow = await Workflow.findOneAndUpdate(
    { _id: workflowId, ...tenantOrgFilter(tenant), status: { $ne: 'archived' } },
    { $set: input },
    { new: true, runValidators: true },
  );
  if (!workflow) {
    const existing = await Workflow.findOne({ _id: workflowId, ...tenantOrgFilter(tenant) });
    if (!existing) throw notFound();
    throw new HttpError(409, 'WORKFLOW_ARCHIVED', 'Archived workflows cannot be modified');
  }
  return workflow;
}

async function transition(
  tenant: TenantContext,
  workflowId: Types.ObjectId | string,
  from: WorkflowStatus,
  to: WorkflowStatus,
) {
  try {
    const updated = await Workflow.findOneAndUpdate(
      { _id: workflowId, ...tenantOrgFilter(tenant), status: from },
      { $set: { status: to } },
      { new: true },
    );
    if (updated) return updated;
  } catch (err) {
    // A-13 partial unique index fired: another workflow is already ACTIVE
    // for this event. Map to 409 — the DB is the final enforcement layer.
    if (isDuplicateKey(err)) {
      throw new HttpError(
        409,
        'ACTIVE_WORKFLOW_EXISTS',
        'Event already has an active workflow',
      );
    }
    throw err;
  }

  const current = await Workflow.findOne({ _id: workflowId, ...tenantOrgFilter(tenant) });
  if (!current) throw notFound();
  if (current.status === to) return current; // idempotent repeat
  throw new HttpError(
    409,
    'WORKFLOW_INVALID_TRANSITION',
    `Cannot transition workflow from ${current.status} to ${to}`,
  );
}

export function activateWorkflow(tenant: TenantContext, workflowId: Types.ObjectId | string) {
  return transition(tenant, workflowId, 'draft', 'active');
}

export function archiveWorkflow(tenant: TenantContext, workflowId: Types.ObjectId | string) {
  return transition(tenant, workflowId, 'active', 'archived');
}

/**
 * UNQU-312 — activate/rollback: re-point `workflow.activeVersionId` to a
 * PUBLISHED version of THIS workflow (API_DESIGN `activate {versionId}`;
 * lifecycle doc: rollback = pointer re-point, version state unchanged).
 * Single conditional write — pointer integrity is atomic; archived
 * workflows reject pointer changes.
 */
export async function activateWorkflowVersion(
  tenant: TenantContext,
  workflowId: Types.ObjectId | string,
  versionId: Types.ObjectId | string,
  userId: Types.ObjectId | string,
) {
  // UNQU-414 / A-17: pointer re-point + ProcessLog in ONE transaction.
  // Version must exist within tenant AND belong to this workflow — a
  // cross-workflow or cross-tenant id yields the same uniform 404.
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const version = await WorkflowVersion.findOne({
        _id: versionId,
        workflowId,
        ...tenantOrgFilter(tenant),
      }).session(session);
      if (!version) {
        throw new HttpError(404, 'VERSION_NOT_FOUND', 'Workflow version not found');
      }
      if (version.status !== 'PUBLISHED') {
        throw new HttpError(
          409,
          'VERSION_NOT_PUBLISHED',
          'Only PUBLISHED workflow versions can be activated',
        );
      }
      const workflow = await Workflow.findOne({
        _id: workflowId,
        ...tenantOrgFilter(tenant),
      }).session(session);
      if (!workflow) throw notFound();
      if (workflow.status === 'archived') {
        throw new HttpError(409, 'WORKFLOW_ARCHIVED', 'Archived workflows cannot be modified');
      }
      const previousActiveVersionId = workflow.activeVersionId;
      const res = await Workflow.updateOne(
        {
          _id: workflowId,
          organizationId: tenant.organizationId,
          status: { $ne: 'archived' },
        },
        { $set: { activeVersionId: version._id } },
        { session },
      );
      if (res.matchedCount === 0) {
        throw new HttpError(409, 'WORKFLOW_ARCHIVED', 'Archived workflows cannot be modified');
      }
      await ProcessLog.create(
        [
          {
            organizationId: tenant.organizationId,
            eventId: workflow.eventId,
            workflowId: workflow._id,
            workflowVersionId: version._id,
            action: 'workflow.activate',
            actorType: 'USER',
            actorId: new Types.ObjectId(String(userId)),
            occurredAt: new Date(),
            metadata: {
              previousActiveVersionId: previousActiveVersionId
                ? String(previousActiveVersionId)
                : null,
              activatedVersionId: String(version._id),
              // rollback = re-point away from the previously active version
              kind:
                previousActiveVersionId &&
                String(previousActiveVersionId) !== String(version._id)
                  ? 'rollback'
                  : 'activate',
            },
          },
        ],
        { session },
      );
    });
  } finally {
    await session.endSession();
  }
  const updated = await Workflow.findOne({ _id: workflowId, ...tenantOrgFilter(tenant) });
  if (!updated) throw notFound();
  return updated;
}
