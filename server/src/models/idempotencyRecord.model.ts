import mongoose, { Schema, type InferSchemaType, type Types } from 'mongoose';

/**
 * IdempotencyRecord (UNQU-412) — stores the committed response for a
 * client-supplied `Idempotency-Key` on retry-sensitive queue operations
 * (call-next, serve, recall, complete). The record is inserted INSIDE the same
 * MongoDB transaction as the business effect, so it can only ever exist
 * committed-together-or-not-at-all; a unique index makes concurrent duplicate
 * claims resolve to exactly one execution + replay.
 *
 * Ticket issuance uses its own mechanism (Ticket.idempotencyKey + partial
 * unique index) per QUEUE_DOMAIN_MODEL §6 — this collection covers ops whose
 * result is not a new Ticket.
 */
const idempotencyRecordSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, immutable: true },
    /** e.g. 'counter.call-next', 'ticket.serve', 'ticket.recall', 'ticket.complete' */
    operation: { type: String, required: true },
    /** Resource scope: counterId or ticketId — isolates keys per target. */
    scopeId: { type: String, required: true },
    key: { type: String, required: true, maxlength: 200 },
    /** sha256 of canonical {scopeId, request payload} — detects key reuse w/ different request. */
    fingerprint: { type: String, required: true },
    responseStatus: { type: Number, required: true },
    responseBody: { type: Schema.Types.Mixed, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

idempotencyRecordSchema.index(
  { organizationId: 1, operation: 1, scopeId: 1, key: 1 },
  { unique: true },
);

export type IdempotencyRecordDocument = InferSchemaType<typeof idempotencyRecordSchema> & {
  _id: Types.ObjectId;
  createdAt?: Date;
};
export const IdempotencyRecord = mongoose.model<IdempotencyRecordDocument>(
  'IdempotencyRecord',
  idempotencyRecordSchema,
);
