import type { ReactNode } from 'react';
import { ApiError } from '../../lib/api';

/** Shared admin-console primitives — consistent with operator pages. */

export function Badge({ tone = 'gray', children }: { tone?: 'gray' | 'green' | 'amber' | 'red' | 'blue'; children: ReactNode }) {
  const cls = {
    gray: 'bg-gray-100 text-gray-700',
    green: 'bg-green-100 text-green-800',
    amber: 'bg-amber-100 text-amber-800',
    red: 'bg-red-100 text-red-800',
    blue: 'bg-blue-100 text-blue-800',
  }[tone];
  return <span className={`inline-block rounded px-2 py-0.5 text-xs font-medium ${cls}`}>{children}</span>;
}

export function statusTone(status: string): 'gray' | 'green' | 'amber' | 'red' | 'blue' {
  switch (status) {
    case 'active':
    case 'ACTIVE':
    case 'PUBLISHED':
      return 'green';
    case 'draft':
    case 'DRAFT':
      return 'amber';
    case 'archived':
    case 'ARCHIVED':
    case 'removed':
      return 'gray';
    case 'invited':
      return 'blue';
    default:
      return 'gray';
  }
}

export function ErrorBox({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const message =
    error instanceof ApiError
      ? error.status === 403
        ? 'You do not have permission for this action.'
        : error.status === 404
          ? 'The requested resource was not found.'
          : error.message || 'Something went wrong.'
      : 'Something went wrong. Check your connection and try again.';
  return (
    <div className="rounded border border-red-200 bg-red-50 p-4">
      <p className="text-sm text-red-700">{message}</p>
      {onRetry && (
        <button onClick={onRetry} className="mt-2 rounded border px-3 py-1 text-sm">
          Retry
        </button>
      )}
    </div>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <p className="mt-4 rounded border border-dashed p-6 text-center text-sm text-gray-500">{children}</p>;
}

export function Loading() {
  return <p className="mt-6 text-gray-600">Loading…</p>;
}

export const inputCls = 'mt-1 w-full rounded border px-3 py-2 text-sm';
export const btnPrimary = 'rounded bg-blue-600 px-4 py-2 text-sm text-white disabled:opacity-50';
export const btnSecondary = 'rounded border px-3 py-1.5 text-sm disabled:opacity-50';
export const btnDanger = 'rounded border border-red-300 px-3 py-1.5 text-sm text-red-700 disabled:opacity-50';
