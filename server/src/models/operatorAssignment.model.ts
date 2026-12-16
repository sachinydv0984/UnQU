import mongoose, { Schema, type InferSchemaType, type Types } from 'mongoose';

/**
 * OperatorAssignment (UNQU-505) — ORG-OWNED grant "user X may operate
 * counter Y" (ENTITY_CATALOG §OperatorAssignment, BR-CO-01, REQ-CO-003/005).
 *
 * Lifecycle: `active → removed` (revoke immediate; re-assign reactivates the
 * same document — same pattern as Membership). At most ONE active assignment
 * per (counterId, userId) — enforced by a partial unique index; `removed`
 * rows are retained as history.
 *
 * UNQU-507 consumes `hasActiveCounterAssignment()` (live DB check per
 * BR-Q-10) — this model is the authorization foundation, not the enforcement.
 */
export const ASSIGNMENT_STATUSES = ['active', 'removed'] as const;
export type AssignmentStatus = (typeof ASSIGNMENT_STATUSES)[number];

const operatorAssignmentSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, immutable: true },
    counterId: { type: Schema.Types.ObjectId, ref: 'Counter', required: true, immutable: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
    assignedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    assignedAt: { type: Date },
    validFrom: { type: Date },
    validUntil: { type: Date },
    status: {
      type: String,
      enum: { values: [...ASSIGNMENT_STATUSES], message: 'Invalid assignment status' },
      default: 'active',
    },
  },
  { timestamps: { createdAt: true, updatedAt: true } },
);

// One ACTIVE assignment per user per counter; removed rows don't block reuse.
operatorAssignmentSchema.index(
  { counterId: 1, userId: 1 },
  { unique: true, partialFilterExpression: { status: 'active' } },
);
// "My counters" lookup (REQ-CO-005) + per-user assignment listing.
operatorAssignmentSchema.index({ organizationId: 1, userId: 1, status: 1 });
// Per-counter assignment checks (UNQU-507 enforcement path).
operatorAssignmentSchema.index({ counterId: 1, status: 1 });

export type OperatorAssignmentDocument = InferSchemaType<typeof operatorAssignmentSchema> & {
  _id: Types.ObjectId;
  createdAt?: Date;
  updatedAt?: Date;
};
export const OperatorAssignment = mongoose.model<OperatorAssignmentDocument>(
  'OperatorAssignment',
  operatorAssignmentSchema,
);
