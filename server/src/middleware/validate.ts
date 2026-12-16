import type { NextFunction, Request, Response } from 'express';
import type { ZodType } from 'zod';

export type ValidationSource = 'body' | 'query' | 'params';

export function validate(
  schema: ZodType,
  source: ValidationSource = 'body',
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req[source]);
    if (!result.success) {
      res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: result.error.issues,
        },
      });
      return;
    }
    req[source] = result.data as Request[ValidationSource];
    next();
  };
}
