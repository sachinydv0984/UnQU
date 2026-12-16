import mongoose, { Types } from 'mongoose';
import { HttpError } from '../middleware/errorHandler.js';
import { tenantOrgFilter } from '../lib/tenantScope.js';
import type { TenantContext } from '../middleware/tenantContext.js';
import { Counter } from '../models/counter.model.js';
import { Membership } from '../models/membership.model.js';
import { OperatorAssignment } from '../models/operatorAssignment.model.js';
import { ProcessLog } from '../models/processLog.model.js';

/**
 * Operator↔Counter assignment (UNQU-505) — API_DESIGN assignment rows,
 * BR-CO-01, REQ-CO-003/005.
 *
 * Boundaries:
 * - This task owns assignment GRANT/REVOKE/LIST only. Enforcement on queue
 *   ops (`queue:operate` AND active assignment) is UNQU-507 — consume
 *   `hasActiveCounterAssignment()` there; do not wire it here.
 * - Counter↔step eligibility (UNQU-503/BR-CO-04) is unrelated and untouched.
 * - All writes are tenant-scoped; counter and target membership are verified
 *   server-side — client-supplied ownership is never trusted.
 */

function isDuplicateKey(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000;
}

/** Grant (or reactivate) an operator's assignment to a counter. */
export async function assignOperator(
  tenant: TenantContext,
  counterId: string,
  userId: string,
  actorId: string,
) {
  if (!Types.ObjectId.isValid(counterId)) {
    throw new HttpError(404, 'COUNTER_NOT_FOUND', 'Counter not found');
  }
  if (!Types.ObjectId.isValid(userId)) {
    throw new HttpError(404, 'OPERATOR_NOT_FOUND', 'User is not an active member of this organization');
  }

  const counter = await Counter.findOne({ _id: counterId, ...tenantOrgFilter(tenant) });
  if (!counter) {
    throw new HttpError(404, 'COUNTER_NOT_FOUND', 'Counter not found');
  }
  // BR-CO-01: target must hold an ACTIVE membership in THIS org.
  const membership = await Membership.findOne({
    userId,
    organizationId: tenant.organizationId,
    status: 'active',
  });
  if (!membership) {
    throw new HttpError(404, 'OPERATOR_NOT_FOUND', 'User is not an active member of this organization');
  }

  const session = await mongoose.startSession();
  try {
    const assignment = await session.withTransaction(async () => {
      const existing = await OperatorAssignment.findOne({
        counterId: counter._id,
        userId,
        organizationId: tenant.organizationId,
      }).session(session);

      if (existing?.status === 'active') {
        throw new HttpError(409, 'ASSIGNMENT_EXISTS', 'Operator is already assigned to this counter');
      }

      const now = new Date();
      let doc;
      if (existing) {
        // Reactivate a previously removed assignment (reuse, like Membership).
        doc = await OperatorAssignment.findOneAndUpdate(
          { _id: existing._id, status: 'removed' },
          {
            $set: {
              status: 'active',
              assignedBy: new Types.ObjectId(actorId),
              assignedAt: now,
            },
          },
          { new: true, session },
        );
      } else {
        [doc] = await OperatorAssignment.create(
          [
            {
              organizationId: tenant.organizationId,
              counterId: counter._id,
              userId,
              assignedBy: new Types.ObjectId(actorId),
              assignedAt: now,
              status: 'active',
            },
          ],
          { session },
        );
      }
      if (!doc) {
        throw new HttpError(409, 'ASSIGNMENT_EXISTS', 'Operator is already assigned to this counter');
      }

      await ProcessLog.create(
        [
          {
            organizationId: tenant.organizationId,
            counterId: counter._id,
            action: 'counter.assign',
            actorType: 'USER',
            actorId: new Types.ObjectId(actorId),
            occurredAt: now,
            metadata: { userId: String(userId), counterId: String(counter._id) },
          },
        ],
        { session },
      );
      return doc;
    });
    return assignment;
  } catch (err) {
    if (isDuplicateKey(err)) {
      throw new HttpError(409, 'ASSIGNMENT_EXISTS', 'Operator is already assigned to this counter');
    }
    throw err;
  } finally {
    await session.endSession();
  }
}

/** Revoke an active assignment — immediate (status→removed). */
export async function revokeAssignment(
  tenant: TenantContext,
  counterId: string,
  userId: string,
  actorId: string,
) {
  if (!Types.ObjectId.isValid(counterId)) {
    throw new HttpError(404, 'COUNTER_NOT_FOUND', 'Counter not found');
  }
  if (!Types.ObjectId.isValid(userId)) {
    throw new HttpError(404, 'ASSIGNMENT_NOT_FOUND', 'Assignment not found');
  }

  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      const existing = await OperatorAssignment.findOne({
        counterId,
        userId,
        organizationId: tenant.organizationId,
        status: 'active',
      }).session(session);
      if (!existing) {
        throw new HttpError(404, 'ASSIGNMENT_NOT_FOUND', 'Assignment not found');
      }

      const doc = await OperatorAssignment.findOneAndUpdate(
        { _id: existing._id, status: 'active' },
        { $set: { status: 'removed' } },
        { new: true, session },
      );
      if (!doc) {
        throw new HttpError(404, 'ASSIGNMENT_NOT_FOUND', 'Assignment not found');
      }

      const counter = await Counter.findOne({
        _id: counterId,
        ...tenantOrgFilter(tenant),
      }).session(session).select('_id');

      await ProcessLog.create(
        [
          {
            organizationId: tenant.organizationId,
            counterId: counter?._id,
            action: 'counter.revoke',
            actorType: 'USER',
            actorId: new Types.ObjectId(actorId),
            occurredAt: new Date(),
            metadata: { userId: String(userId), counterId: String(counterId) },
          },
        ],
        { session },
      );
      return doc;
    });
  } finally {
    await session.endSession();
  }
}

/** REQ-CO-005: counters the authenticated operator is actively assigned to. */
export async function listMyCounters(tenant: TenantContext, userId: string) {
  const assignments = await OperatorAssignment.find({
    organizationId: tenant.organizationId,
    userId,
    status: 'active',
  }).select('counterId').lean();
  const counterIds = assignments.map((a) => a.counterId);
  if (counterIds.length === 0) return [];
  // Return ALL assigned counters incl. disabled — the response carries
  // `status` so clients can render availability (REQ-CO-005).
  return Counter.find({
    _id: { $in: counterIds },
    organizationId: tenant.organizationId,
  }).sort({ code: 1 }).lean();
}

/**
 * UNQU-507 integration point (BR-Q-10): live check that `userId` holds an
 * ACTIVE assignment to `counterId` in this org AND still has an active
 * membership. Call inside the queue-op transaction boundary.
 */
export async function hasActiveCounterAssignment(
  tenant: TenantContext,
  userId: string,
  counterId: string,
  session?: mongoose.ClientSession,
): Promise<boolean> {
  const now = new Date();
  const q = OperatorAssignment.findOne({
    organizationId: tenant.organizationId,
    counterId,
    userId,
    status: 'active',
    $and: [
      { $or: [{ validFrom: { $exists: false } }, { validFrom: { $lte: now } }] },
      { $or: [{ validUntil: { $exists: false } }, { validUntil: { $gte: now } }] },
    ],
  }).select('_id');
  const assignment = session ? await q.session(session) : await q;
  if (!assignment) return false;
  const mq = Membership.findOne({
    userId,
    organizationId: tenant.organizationId,
    status: 'active',
  }).select('_id');
  const membership = session ? await mq.session(session) : await mq;
  return membership !== null;
}

/**
 * UNQU-712 — list a counter's operator assignments (all statuses) for the
 * admin console. Counter is tenant-scoped first (uniform 404 cross-tenant).
 * Populates user name/email for display; assignmentView shape is applied by
 * the controller.
 */
export async function listCounterAssignments(
  tenant: TenantContext,
  counterId: string,
) {
  if (!Types.ObjectId.isValid(counterId)) {
    throw new HttpError(404, 'COUNTER_NOT_FOUND', 'Counter not found');
  }
  const counter = await Counter.findOne({ _id: counterId, ...tenantOrgFilter(tenant) });
  if (!counter) {
    throw new HttpError(404, 'COUNTER_NOT_FOUND', 'Counter not found');
  }
  return OperatorAssignment.find({
    counterId: counter._id,
    organizationId: tenant.organizationId,
  })
    .populate('userId', 'name email')
    .sort({ assignedAt: -1 })
    .lean();
}
