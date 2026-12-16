import { describe, expect, it } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { ZodError, z } from 'zod';
import { errorHandler, HttpError, notFoundHandler } from '../src/middleware/errorHandler.js';

function mockRes() {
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
  return res as unknown as Response & { statusCode: number; body: unknown };
}

const req = { method: 'GET', originalUrl: '/x' } as Request;
const next = (() => {}) as NextFunction;

describe('errorHandler', () => {
  it('maps HttpError to its status/code', () => {
    const res = mockRes();
    errorHandler(new HttpError(403, 'FORBIDDEN', 'Denied'), req, res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ success: false, error: { code: 'FORBIDDEN' } });
  });

  it('maps ZodError to 400 VALIDATION_ERROR', () => {
    const res = mockRes();
    const zodError = z.object({ a: z.string() }).safeParse({ a: 1 }).error as ZodError;
    errorHandler(zodError, req, res, next);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });

  it('maps unknown errors to 500 without leaking details', () => {
    const res = mockRes();
    errorHandler(new Error('db password is hunter2'), req, res, next);
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({
      success: false,
      error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' },
    });
  });
});

describe('notFoundHandler', () => {
  it('returns 404 envelope', () => {
    const res = mockRes();
    notFoundHandler(req, res);
    expect(res.statusCode).toBe(404);
    expect(res.body).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });
});
