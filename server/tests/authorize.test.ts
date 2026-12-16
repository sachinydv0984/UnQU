import { describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { Types } from 'mongoose';
import { requirePermission } from '../src/middleware/authorize.js';
import type { TenantContext } from '../src/middleware/tenantContext.js';

function mockRes() {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };
  return res as unknown as Response & { status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> };
}

const tenant = (role: string): TenantContext => ({
  userId: new Types.ObjectId(),
  organizationId: new Types.ObjectId(),
  role: role as TenantContext['role'],
});

function run(permission: Parameters<typeof requirePermission>[0], req: Partial<Request>) {
  const res = mockRes();
  const next = vi.fn() as NextFunction;
  requirePermission(permission)(req as Request, res, next);
  return { res, next };
}

describe('requirePermission middleware', () => {
  it('denies when tenant context is missing (default-deny)', () => {
    const { res, next } = run('org:read', { tenant: undefined });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('denies roles lacking the permission', () => {
    for (const perm of ['org:manage', 'member:read', 'member:manage', 'event:manage', 'analytics:read'] as const) {
      const { res, next } = run(perm, { tenant: tenant('OPERATOR') });
      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    }
  });

  it('allows roles holding the permission', () => {
    const { next } = run('queue:operate', { tenant: tenant('OPERATOR') });
    expect(next).toHaveBeenCalledOnce();

    const { next: next2 } = run('member:manage', { tenant: tenant('ORG_ADMIN') });
    expect(next2).toHaveBeenCalledOnce();
  });

  it('denies unknown/malformed roles even with a valid-looking tenant', () => {
    const { res, next } = run('org:read', { tenant: tenant('SUPER_ADMIN') });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('returns the standard error envelope', () => {
    const { res } = run('org:manage', { tenant: tenant('OPERATOR') });
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        error: expect.objectContaining({ code: 'FORBIDDEN' }),
      }),
    );
  });
});
