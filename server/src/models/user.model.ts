import mongoose, { type HydratedDocument } from 'mongoose';

export const USER_STATUSES = ['active', 'suspended'] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

export interface IUser {
  name: string;
  email: string;
  passwordHash: string;
  status: UserStatus;
  /**
   * Token-invalidation counter (UNQU-204). Access tokens carry this value in
   * the `av` claim; the auth middleware rejects tokens whose `av` no longer
   * matches. Increment on password change/reset or suspected compromise to
   * invalidate all outstanding tokens.
   */
  authVersion: number;
}

export type UserDocument = HydratedDocument<IUser>;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const userSchema = new mongoose.Schema<IUser>(
  {
    name: { type: String, required: true, trim: true },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      match: [EMAIL_PATTERN, 'Invalid email address'],
    },
    passwordHash: { type: String, required: true, select: false },
    status: {
      type: String,
      enum: { values: [...USER_STATUSES], message: 'Invalid account status' },
      default: 'active',
    },
    authVersion: { type: Number, default: 0, min: 0 },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret: Record<string, unknown>) {
        delete ret.passwordHash;
        delete ret.__v;
        return ret;
      },
    },
    toObject: {
      transform(_doc, ret: Record<string, unknown>) {
        delete ret.passwordHash;
        delete ret.__v;
        return ret;
      },
    },
  },
);

export const User =
  (mongoose.models.User as mongoose.Model<IUser> | undefined) ??
  mongoose.model<IUser>('User', userSchema);
