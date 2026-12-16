import { getAccessToken } from './auth';

export interface ApiSuccess<T> {
  success: true;
  data: T;
  meta?: Record<string, unknown>;
}

export interface ApiFailure {
  success: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export type ApiResponse<T> = ApiSuccess<T> | ApiFailure;

export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
    public details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const BASE_URL = import.meta.env.VITE_API_URL ?? '';

export async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  // Staff JWT attached automatically when present (ADR-011 sessionStorage).
  // Public endpoints ignore the header; requireAuth routes consume it.
  const token = getAccessToken();
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
    ...init,
  });

  const body = (await res.json().catch(() => null)) as ApiResponse<T> | null;

  if (!res.ok || !body || !body.success) {
    const err = body && !body.success ? body.error : null;
    throw new ApiError(err?.code ?? 'UNKNOWN', err?.message ?? `Request failed (${res.status})`, res.status, err?.details);
  }

  return body.data;
}

export function get<T>(path: string): Promise<T> {
  return apiRequest<T>(path);
}
