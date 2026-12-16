import mongoose, { Schema } from 'mongoose';

/**
 * Sequence — SYSTEM per-event monotonic counter (UNQU-402, QUEUE_DOMAIN §7).
 * `_id` embeds the tenant-scoped parent (`"event:<eventId>:token"`, DS-09);
 * no `organizationId` field — the caller resolves the event inside tenant
 * context before incrementing (DATABASE_SCHEMA §3). `$inc` is the only
 * mutation; gaps cannot occur because allocation runs inside the issue
 * transaction (rollback restores the counter).
 */
const sequenceSchema = new Schema(
  {
    _id: { type: String, required: true },
    value: { type: Number, required: true, default: 0 },
  },
  { timestamps: true },
);

export const Sequence = mongoose.model('Sequence', sequenceSchema);
