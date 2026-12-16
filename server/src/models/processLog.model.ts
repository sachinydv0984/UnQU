import mongoose, { Schema, type InferSchemaType, type Types } from 'mongoose';

/**
 * ProcessLog — ORG-OWNED, APPEND-ONLY audit trail (UNQU-402 model; writes for
 * queue transitions arrive with UNQU-405+, config changes with UNQU-414).
 * Covers both ticket transitions and workflow/counter config events via
 * nullable ticketId + workflowId/workflowVersionId (REQ-WF-011/CO-007).
 * Application flows never update or delete entries.
 */
export const PROCESS_LOG_ACTOR_TYPES = ['USER', 'SYSTEM', 'CUSTOMER'] as const;
export type ProcessLogActorType = (typeof PROCESS_LOG_ACTOR_TYPES)[number];

const processLogSchema = new Schema(
  {
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      immutable: true,
    },
    ticketId: { type: Schema.Types.ObjectId, ref: 'Ticket' },
    eventId: { type: Schema.Types.ObjectId, ref: 'Event' },
    workflowId: { type: Schema.Types.ObjectId, ref: 'Workflow' },
    workflowVersionId: { type: Schema.Types.ObjectId, ref: 'WorkflowVersion' },
    stepKey: { type: String },
    fromStatus: { type: String },
    toStatus: { type: String },
    action: { type: String, required: true },
    actorType: {
      type: String,
      enum: { values: [...PROCESS_LOG_ACTOR_TYPES], message: 'Invalid actor type' },
      required: true,
    },
    actorId: { type: Schema.Types.ObjectId, ref: 'User' },
    counterId: { type: Schema.Types.ObjectId },
    occurredAt: { type: Date, required: true },
    metadata: { type: Schema.Types.Mixed },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

processLogSchema.index({ ticketId: 1, occurredAt: 1 });
processLogSchema.index({ eventId: 1, occurredAt: 1 });
processLogSchema.index({ organizationId: 1, occurredAt: 1 });

export type ProcessLogDocument = InferSchemaType<typeof processLogSchema> & {
  _id: Types.ObjectId;
  createdAt?: Date;
};
export const ProcessLog = mongoose.model<ProcessLogDocument>('ProcessLog', processLogSchema);
