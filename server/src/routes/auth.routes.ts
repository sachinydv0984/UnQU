import { Router } from 'express';
import type { RequestHandler } from 'express';
import { register, login, me } from '../controllers/auth.controller.js';
import { asyncHandler } from '../lib/asyncHandler.js';
import { requireAuth } from '../middleware/authenticate.js';
import { validate } from '../middleware/validate.js';
import { registerSchema, loginSchema } from '../schemas/auth.schema.js';

export interface AuthRouterDeps {
  registerLimiter: RequestHandler;
  loginLimiter: RequestHandler;
}

export function createAuthRouter(deps: AuthRouterDeps): Router {
  const router = Router();

  router.post(
    '/register',
    deps.registerLimiter,
    validate(registerSchema),
    asyncHandler(register),
  );
  router.post('/login', deps.loginLimiter, validate(loginSchema), asyncHandler(login));
  router.get('/me', requireAuth, asyncHandler(me));

  return router;
}
