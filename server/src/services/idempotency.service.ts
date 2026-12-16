import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { HttpError } from '../middleware/errorHandler.js';
import type { TenantContext } from '../middleware/tenantContext.js';
import { IdempotencyRecord } from '../models/idempotencyRecord.model.js';

/**
 * HTTP idempotency for retry-sensitive queue ops (UNQU-412).
 *
 * Contract:
 * - Key transport: `Idempotency-Key` header (1–200 visible-ASCII chars).
 * - Scope: unique `(organizationId, operation, scopeId, key)` — keys are
 *   per-tenant, per-operation, per-resource; the same key on a different
 *   counter/ticket is an independent operation.
 * - Fingerprint: sha256 of canonical JSON `{scopeId, payload}` — same key +
 *   different semantic request → `409 IDEMPOTENCY_CONFLICT`.
 * - Execution: record claim + business effect + stored response commit in ONE
 *   MongoDB transaction. A concurrent duplicate blocks on the unique index
 *   until the winner commits, then replays the stored response — the business
 *   op runs exactly once. If the winner aborts, the loser's claim succeeds
 *   and it executes normally.
 * - No key → operation executes normally (backward compatible).
 */

export const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,200}$/;

export function assertIdempotencyKey(key: string | undefined): asserts key is string {
  if (key !== undefined && !IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw new HttpError(400, 'INVALID_IDEMPOTENCY_KEY', 'Invalid Idempotency-Key header');
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}

export function requestFingerprint(scopeId: string, payload: unknown): string {
  return createHash('sha256')
    .update(stableStringify({ scopeId, payload: payload ?? {} }))
    .digest('hex');
}

export interface IdempotentResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface IdempotentResult extends IdempotentResponse {
  /** true when the stored response was replayed (no business effect ran). */
  replayed: boolean;
}

function isDuplicateKey(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000;
}

/**
 * Run `execute` under idempotency for `key`. Returns the fresh result or the
 * stored replay. `execute` receives the transaction session and must return
 * the HTTP status + `data` body to persist for replays.
 */
export async function runIdempotent(
  tenant: TenantContext,
  operation: string,
  scopeId: string,
  key: string,
  fingerprint: string,
  execute: (session: mongoose.ClientSession) => Promise<IdempotentResponse>,
): Promise<IdempotentResult> {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      const existing = await IdempotencyRecord.findOne({
        organizationId: tenant.organizationId,
        operation,
        scopeId,
        key,
      }).session(session);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new HttpError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Idempotency-Key was already used with a different request',
          );
        }
        return { status: existing.responseStatus, body: existing.responseBody as Record<string, unknown>, replayed: true };
      }

      const record = await IdempotencyRecord.create(
        [
          {
            organizationId: tenant.organizationId,
            operation,
            scopeId,
            key,
            fingerprint,
            responseStatus: 200,
            responseBody: {},
          },
        ],
        { session },
      );

      const result: IdempotentResult = { ...(await execute(session)), replayed: false };
      await IdempotencyRecord.updateOne(
        { _id: record[0]._id },
        { $set: { responseStatus: result.status, responseBody: result.body } },
        { session },
      );
      return result;
    });
  } catch (err) {
    // Unique-index race: winner committed between our lookup and insert.
    // Its record now exists → replay it (or conflict if fingerprint differs).
    if (isDuplicateKey(err)) {
      const existing = await IdempotencyRecord.findOne({
        organizationId: tenant.organizationId,
        operation,
        scopeId,
        key,
      });
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new HttpError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Idempotency-Key was already used with a different request',
          );
        }
        return { status: existing.responseStatus, body: existing.responseBody as Record<string, unknown>, replayed: true };
      }
    }
    throw err;
  } finally {
    await session.endSession();
  }
}
