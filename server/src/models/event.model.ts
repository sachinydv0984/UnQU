import mongoose, { type HydratedDocument, type Types } from 'mongoose';

export const EVENT_STATUSES = ['draft', 'active', 'archived'] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

export interface IEvent {
  organizationId: Types.ObjectId;
  name: string;
  description?: string;
  status: EventStatus;
  tokenPrefix: string;
  activeFrom?: Date;
  activeUntil?: Date;
  settings?: Record<string, unknown>;
}

export type EventDocument = HydratedDocument<IEvent>;

const eventSchema = new mongoose.Schema<IEvent>(
  {
    // Tenant ownership is immutable (UNQU-206 contract): an event can never be
    // reparented to another organization.
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      immutable: true,
    },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, trim: true, maxlength: 2000 },
    status: {
      type: String,
      enum: { values: [...EVENT_STATUSES], message: 'Invalid event status' },
      default: 'draft',
    },
    // Human-facing token prefix (e.g. "EVT"). Org-facing identifier — NOT
    // unique per DATABASE_DESIGN (tokens are unique via per-event sequence).
    tokenPrefix: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      match: [/^[A-Z0-9]{2,8}$/, 'tokenPrefix must be 2-8 uppercase letters/digits'],
    },
    activeFrom: { type: Date },
    activeUntil: { type: Date },
    settings: { type: mongoose.Schema.Types.Mixed },
  },
  { timestamps: true },
);

// Org event list + active-event resolution (issuance hot path, UNQU-302).
eventSchema.index({ organizationId: 1, status: 1 });

export const Event =
  (mongoose.models.Event as mongoose.Model<IEvent> | undefined) ??
  mongoose.model<IEvent>('Event', eventSchema);
