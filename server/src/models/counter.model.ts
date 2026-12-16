import mongoose, { Schema, type InferSchemaType, type Types } from 'mongoose';

/**
 * Counter — ORG-OWNED service point (UNQU-501, ENTITY_CATALOG §Counter,
 * DATABASE_DESIGN `counters`). A desk/window that calls tokens.
 *
 * Ownership: `organizationId` denormalized+immutable (tenant filter); `eventId`
 * immutable parent ref — org↔event consistency is enforced by the service
 * layer at creation (UNQU-502), matching the membership/event pattern.
 * `stepKeys[]` are step-key STRINGS resolved against the ticket's pinned
 * WorkflowVersion at call time (DATABASE_DESIGN §refs) — deliberately not
 * ObjectId refs, since steps are embedded per-version.
 * Availability is derived, never stored (BR-Q-11/DS-06).
 */
export const COUNTER_STATUSES = ['active', 'disabled'] as const;
export type CounterStatus = (typeof COUNTER_STATUSES)[number];

const counterSchema = new Schema(
  {
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      immutable: true,
    },
    eventId: { type: Schema.Types.ObjectId, ref: 'Event', required: true, immutable: true },
    name: { type: String, required: true, trim: true, maxlength: 200 },
    code: { type: String, required: true, trim: true, maxlength: 40 },
    status: {
      type: String,
      enum: { values: [...COUNTER_STATUSES], message: 'Invalid counter status' },
      default: 'active',
    },
    stepKeys: { type: [String], default: [] },
  },
  { timestamps: true },
);

// BR-CO-03: org-facing code unique per event (tenant-scoped, never global).
counterSchema.index({ eventId: 1, code: 1 }, { unique: true });
// Active counter list per event (UNQU-502 list endpoint).
counterSchema.index({ eventId: 1, status: 1 });

export type CounterDocument = InferSchemaType<typeof counterSchema> & {
  _id: Types.ObjectId;
  createdAt?: Date;
  updatedAt?: Date;
};
export const Counter = mongoose.model<CounterDocument>('Counter', counterSchema);
