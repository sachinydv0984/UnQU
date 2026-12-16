import mongoose, { Schema, type InferSchemaType, type Types } from 'mongoose';

/**
 * Ticket — ORG-OWNED central aggregate (UNQU-402, QUEUE_DOMAIN_MODEL §7).
 * One customer's place in one event's queue. `workflowVersionId` is the
 * immutable pin (REQ-WF-008/DS-04): the engine resolves steps from the bound
 * version only, never from `workflow.activeVersionId`.
 *
 * QueueEntry is deliberately NOT a separate entity (A-16): step occupancy is
 * `(currentStepKey, status, stepEnteredAt)` here; position is computed.
 */
export const TICKET_STATUSES = [
  'WAITING',
  'CALLED',
  'SERVING',
  'DONE',
  'CANCELLED',
  'SKIPPED',
] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

const ticketSchema = new Schema(
  {
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      immutable: true,
    },
    eventId: { type: Schema.Types.ObjectId, ref: 'Event', required: true, immutable: true },
    token: { type: String, required: true },
    sequence: { type: Number, required: true },
    workflowVersionId: {
      type: Schema.Types.ObjectId,
      ref: 'WorkflowVersion',
      required: true,
      immutable: true,
    },
    customerUserId: { type: Schema.Types.ObjectId, ref: 'User' },
    customerRef: { type: String, maxlength: 200 },
    // UNQU-705: customer lookup credential (bearer secret — stored raw so
    // UNQU-412 idempotent replays can return it; NOT a display token).
    lookupToken: { type: String },
    idempotencyKey: { type: String, maxlength: 200 },
    status: {
      type: String,
      enum: { values: [...TICKET_STATUSES], message: 'Invalid ticket status' },
      default: 'WAITING',
    },
    currentStepKey: { type: String, required: true },
    stepEnteredAt: { type: Date, required: true },
    servingStartedAt: { type: Date },
    issuedAt: { type: Date, required: true },
    completedAt: { type: Date },
  },
  { timestamps: true },
);

// BR-Q-01: token unique per event. Sequence is monotonic and never reused
// (A-11), so an unconditional unique index subsumes the "non-terminal only"
// rule — MongoDB partialFilterExpression cannot express `$nin`, and no
// legitimate token repeat can ever occur.
ticketSchema.index({ eventId: 1, token: 1 }, { unique: true });
ticketSchema.index({ lookupToken: 1 }, { unique: true, sparse: true });
// FIFO hot path: call-next candidate scan + computed position (QUEUE_DOMAIN §8).
ticketSchema.index({ eventId: 1, currentStepKey: 1, status: 1, stepEnteredAt: 1, sequence: 1 });
// Customer history lookups (UNQU-706).
ticketSchema.index({ customerUserId: 1 }, { sparse: true });

// UNQU-412: idempotent issuance — unique per event, only when a key is present.
ticketSchema.index(
  { eventId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
);

export type TicketDocument = InferSchemaType<typeof ticketSchema> & {
  _id: Types.ObjectId;
  createdAt?: Date;
  updatedAt?: Date;
};
export const Ticket = mongoose.model<TicketDocument>('Ticket', ticketSchema);
