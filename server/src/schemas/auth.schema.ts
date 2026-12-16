import { z } from 'zod';
import { RESERVED_ORG_SLUGS } from '../models/organization.model.js';

const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email('Invalid email address')
  .max(254);

const passwordSchema = z.string().min(8, 'Password must be at least 8 characters').max(128);

const nameSchema = z.string().trim().min(1, 'Name is required').max(100);

const orgSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase letters, numbers and hyphens')
  .refine((v) => !(RESERVED_ORG_SLUGS as readonly string[]).includes(v), {
    message: 'Slug is reserved',
  });

export const registerSchema = z
  .object({
    name: nameSchema,
    email: emailSchema,
    password: passwordSchema,
    organization: z
      .object({
        name: z.string().trim().min(1, 'Organization name is required').max(120),
        slug: orgSlugSchema,
      })
      .strict()
      .optional(),
  })
  .strict();

export const loginSchema = z
  .object({
    email: emailSchema,
    password: z.string().min(1, 'Password is required').max(128),
  })
  .strict();

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
