import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

export interface E2eFixtures {
  apiBase: string;
  appBase: string;
  token: string;
  orgId: string;
  eventId: string;
  counterId: string;
  workflowId: string;
  versionId: string;
  email: string;
  password: string;
  operator: { email: string; password: string; userId: string };
}

export function fixtures(): E2eFixtures {
  return JSON.parse(readFileSync(join(here, 'fixtures.json'), 'utf8')) as E2eFixtures;
}

export async function api(
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): Promise<{ ok: boolean; status: number; body: any }> {
  const f = fixtures();
  const res = await fetch(`${f.apiBase}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* non-JSON */
  }
  return { ok: res.ok, status: res.status, body: parsed };
}

/** Staff op helpers — used for fixture-level queue transitions (no operator UI exists). */
export async function callNext(counterId: string, token: string) {
  return api('POST', `/counters/${counterId}/call-next`, {}, token);
}
export async function serveTicket(ticketId: string, token: string) {
  return api('POST', `/tickets/${ticketId}/serve`, {}, token);
}
export async function completeTicket(ticketId: string, token: string) {
  return api('POST', `/tickets/${ticketId}/complete`, {}, token);
}
/** Provision a fresh event+counter+published workflow for queue-op tests (isolated FIFO). */
export async function provisionEvent(token: string, orgId: string) {
  const f = fixtures();
  const ev = await api('POST', `/organizations/${orgId}/events`, { name: `E2E ${Date.now()}` }, token);
  const eventId = ev.body.data.event.id as string;
  await api('POST', `/events/${eventId}/activate`, {}, token);
  const co = await api('POST', `/events/${eventId}/counters`, { name: 'C', code: `C${Date.now() % 100000}`, stepKeys: ['step-a'] }, token);
  const counterId = co.body.data.counter.id as string;
  const wf = await api('POST', `/events/${eventId}/workflows`, { name: 'W' }, token);
  const workflowId = wf.body.data.workflow.id as string;
  const ver = await api('POST', `/workflows/${workflowId}/versions`, {}, token);
  const versionId = ver.body.data.version.id as string;
  await api('POST', `/workflowversions/${versionId}/steps`,
    { key: 'step-a', name: 'Step A', estimatedDurationSec: 60, counterIds: [counterId] }, token);
  await api('POST', `/workflowversions/${versionId}/publish`, {}, token);
  await api('POST', `/workflows/${workflowId}/activate`, {}, token);
  await api('POST', `/workflows/${workflowId}/activate`, { versionId }, token);
  return { eventId, counterId, workflowId, versionId };
}

export async function issueStaffTicket(eventId: string, token: string) {
  return api('POST', `/events/${eventId}/tickets`, {}, token);
}
export async function issuePublicTicket(eventId: string) {
  return api('POST', `/public/events/${eventId}/tickets`, { idempotencyKey: crypto.randomUUID() });
}
