import { describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import { sendError, sendSuccess } from '../src/lib/apiResponse.js';

function mockRes(): Response & { statusCode?: number; body?: unknown } {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as unknown as Response & { statusCode?: number; body?: unknown };
}

describe('apiResponse envelope', () => {
  it('sendSuccess wraps data in success envelope', () => {
    const res = mockRes();
    sendSuccess(res, { ok: true });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, data: { ok: true } });
  });

  it('sendSuccess supports custom status and meta', () => {
    const res = mockRes();
    sendSuccess(res, [], 201, { total: 0 });
    expect(res.statusCode).toBe(201);
    expect(res.body).toEqual({ success: true, data: [], meta: { total: 0 } });
  });

  it('sendError wraps error details in failure envelope', () => {
    const res = mockRes();
    sendError(res, 403, 'FORBIDDEN', 'No access', { reason: 'tenant' });
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({
      success: false,
      error: { code: 'FORBIDDEN', message: 'No access', details: { reason: 'tenant' } },
    });
  });

  it('sendError omits details when undefined', () => {
    const res = mockRes();
    sendError(res, 404, 'NOT_FOUND', 'Missing');
    expect(res.body).toEqual({
      success: false,
      error: { code: 'NOT_FOUND', message: 'Missing' },
    });
  });
});
