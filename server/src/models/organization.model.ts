import mongoose, { type HydratedDocument } from 'mongoose';

export const ORGANIZATION_STATUSES = ['active', 'suspended'] as const;
export type OrganizationStatus = (typeof ORGANIZATION_STATUSES)[number];

export const RESERVED_ORG_SLUGS = [
  'admin',
  'api',
  'app',
  'assets',
  'auth',
  'billing',
  'cdn',
  'dashboard',
  'docs',
  'help',
  'login',
  'mail',
  'register',
  'settings',
  'static',
  'status',
  'support',
  'www',
] as const;

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface IOrganization {
  name: string;
  slug: string;
  status: OrganizationStatus;
  settings?: Record<string, unknown>;
  adminOpsVersion: number;
}

export type OrganizationDocument = HydratedDocument<IOrganization>;

const organizationSchema = new mongoose.Schema<IOrganization>(
  {
    name: { type: String, required: true, trim: true },
    slug: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      immutable: true,
      match: [SLUG_PATTERN, 'Slug must be lowercase letters, numbers and hyphens'],
      validate: {
        validator: (v: string) => !(RESERVED_ORG_SLUGS as readonly string[]).includes(v),
        message: 'Slug is reserved',
      },
    },
    status: {
      type: String,
      enum: { values: [...ORGANIZATION_STATUSES], message: 'Invalid organization status' },
      default: 'active',
    },
    settings: { type: mongoose.Schema.Types.Mixed },
    // Concurrency guard: incremented inside admin-mutation transactions so
    // concurrent last-admin operations conflict and serialize (UNQU-203).
    adminOpsVersion: { type: Number, default: 0, select: false },
  },
  { timestamps: true },
);

function rejectSlugMutation(this: mongoose.Query<unknown, IOrganization>): void {
  const update = this.getUpdate() as
    | { slug?: unknown; $set?: { slug?: unknown } }
    | undefined;
  if (update && ('slug' in update || update.$set && 'slug' in update.$set)) {
    throw new Error('Organization slug is immutable');
  }
}

organizationSchema.pre('findOneAndUpdate', rejectSlugMutation);
organizationSchema.pre('updateOne', rejectSlugMutation);
organizationSchema.pre('updateMany', rejectSlugMutation);

export const Organization =
  (mongoose.models.Organization as mongoose.Model<IOrganization> | undefined) ??
  mongoose.model<IOrganization>('Organization', organizationSchema);
