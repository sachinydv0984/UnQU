import type { Request, Response } from 'express';
import { sendSuccess } from '../lib/apiResponse.js';
import { registerUser, loginUser } from '../services/auth.service.js';
import { listMyMemberships } from '../services/membership.service.js';
import type { RegisterInput, LoginInput } from '../schemas/auth.schema.js';

export async function register(req: Request, res: Response): Promise<void> {
  const input = req.body as RegisterInput;
  const result = await registerUser(input);
  sendSuccess(res, result, 201);
}

export async function login(req: Request, res: Response): Promise<void> {
  const input = req.body as LoginInput;
  const result = await loginUser(input);
  sendSuccess(res, result);
}

export async function me(req: Request, res: Response): Promise<void> {
  // UNQU-711: include the caller's org memberships so clients can resolve
  // tenant context after login (org discovery was previously impossible).
  const memberships = await listMyMemberships(req.user!.id);
  sendSuccess(res, { user: req.user, memberships });
}
