import { z } from 'zod';
import { MEMBERSHIP_ROLES } from '../models/membership.model.js';

const objectIdSchema = z.string().regex(/^[a-fA-F0-9]{24}$/, 'Invalid identifier');

export const memberParamsSchema = z
  .object({ orgId: objectIdSchema, userId: objectIdSchema })
  .strict();

export const inviteMemberSchema = z
  .object({
    userId: objectIdSchema,
    role: z.enum(MEMBERSHIP_ROLES).optional(),
  })
  .strict();

export const updateMemberRoleSchema = z
  .object({ role: z.enum(MEMBERSHIP_ROLES) })
  .strict();

export type InviteMemberInput = z.infer<typeof inviteMemberSchema>;
export type UpdateMemberRoleInput = z.infer<typeof updateMemberRoleSchema>;
