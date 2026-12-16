import mongoose, { type HydratedDocument, type Types } from 'mongoose';

export const MEMBERSHIP_ROLES = ['ORG_ADMIN', 'OPERATOR'] as const;
export type MembershipRole = (typeof MEMBERSHIP_ROLES)[number];

export const MEMBERSHIP_STATUSES = ['invited', 'active', 'removed'] as const;
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];

export interface IMembership {
  userId: Types.ObjectId;
  organizationId: Types.ObjectId;
  role: MembershipRole;
  status: MembershipStatus;
  invitedBy?: Types.ObjectId;
  invitedAt?: Date;
}

export type MembershipDocument = HydratedDocument<IMembership>;

const membershipSchema = new mongoose.Schema<IMembership>(
  {
    // Ownership refs are immutable (UNQU-206): a membership can never be
    // reparented to a different user or organization after creation.
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      immutable: true,
    },
    role: {
      type: String,
      enum: { values: [...MEMBERSHIP_ROLES], message: 'Invalid membership role' },
      required: true,
    },
    status: {
      type: String,
      enum: { values: [...MEMBERSHIP_STATUSES], message: 'Invalid membership status' },
      default: 'active',
    },
    invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    invitedAt: { type: Date },
  },
  { timestamps: true },
);

// One membership per user per organization — the uniqueness authority.
membershipSchema.index({ userId: 1, organizationId: 1 }, { unique: true });
// Tenant middleware hot path: "is this user an active member of this org?"
membershipSchema.index({ organizationId: 1, status: 1 });
// "My memberships across orgs" (e.g. /auth/me): userId prefix + status filter.
membershipSchema.index({ userId: 1, status: 1 });

export const Membership =
  (mongoose.models.Membership as mongoose.Model<IMembership> | undefined) ??
  mongoose.model<IMembership>('Membership', membershipSchema);
