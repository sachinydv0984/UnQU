import { describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { validate } from '../src/middleware/validate.js';

const schema = z.object({ name: z.string().min(1), age: z.coerce.number().int().positive() });

function mockReqRes(source: 'body' | 'query' | 'params', payload: unknown) {
  const req = { [source]: payload } as unknown as Request;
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
  const next = vi.fn() as unknown as NextFunction;
  return { req, res: res as unknown as Response & { statusCode: number; body: unknown }, next };
}

describe('validate middleware', () => {
  it('passes valid body and replaces req.body with parsed data', () => {
    const { req, res, next } = mockReqRes('body', { name: 'Ada', age: '30' });
    validate(schema, 'body')(req, res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(req.body).toEqual({ name: 'Ada', age: 30 });
  });

  it('rejects invalid body with 400 VALIDATION_ERROR', () => {
    const { req, res, next } = mockReqRes('body', { name: '', age: -1 });
    validate(schema, 'body')(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
    const body = res.body as { success: boolean; error: { code: string; details: unknown[] } };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details.length).toBeGreaterThan(0);
  });

  it('validates query source', () => {
    const { req, res, next } = mockReqRes('query', { name: 'Bo', age: '41' });
    validate(schema, 'query')(req, res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(req.query).toEqual({ name: 'Bo', age: 41 });
  });

  it('validates params source', () => {
    const idSchema = z.object({ id: z.string().uuid() });
    const { req, res, next } = mockReqRes('params', { id: 'not-a-uuid' });
    validate(idSchema, 'params')(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
  });
});
