import { apiRequest, get } from './api';

/**
 * UNQU-711 — staff/operator API surface. Types mirror the verified backend
 * contracts (counterView / ticketView / queue snapshot / auth-me).
 */

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  status: string;
}

export interface MembershipInfo {
  organizationId: string;
  organizationName: string | null;
  organizationSlug: string | null;
  organizationStatus: string | null;
  role: 'ORG_ADMIN' | 'OPERATOR';
  status: 'invited' | 'active';
}

export interface StaffCounter {
  id: string;
  organizationId: string;
  eventId: string;
  name: string;
  code: string;
  status: 'active' | 'disabled';
  stepKeys: string[];
  availability?: 'idle' | 'busy';
}

export interface StaffTicket {
  id: string;
  organizationId: string;
  eventId: string;
  token: string;
  sequence: number;
  workflowVersionId: string;
  customerRef: string | null;
  status: 'WAITING' | 'CALLED' | 'SERVING' | 'DONE' | 'CANCELLED' | 'SKIPPED';
  currentStepKey: string | null;
  issuedAt: string;
  stepEnteredAt: string;
  servingStartedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface QueueWaitingTicket {
  id: string;
  token: string;
  sequence: number;
  position: number;
  stepEnteredAt: string;
  issuedAt: string;
  customerRef: string | null;
}

export interface QueueStep {
  stepKey: string;
  waiting: QueueWaitingTicket[];
}

export interface RegisterOrganizationInput {
  name: string;
  slug: string;
}

export interface RegisterInput {
  name: string;
  email: string;
  password: string;
  organization?: RegisterOrganizationInput;
}

export interface RegisteredOrganization {
  id: string;
  name: string;
  slug: string;
  status: string;
}

export interface RegisteredMembership {
  id: string;
  role: 'ORG_ADMIN' | 'OPERATOR';
  status: string;
}

export interface RegisterResult {
  user: AuthUser;
  organization?: RegisteredOrganization | null;
  membership?: RegisteredMembership | null;
}

export function register(input: RegisterInput) {
  return apiRequest<RegisterResult>('/api/v1/auth/register', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function login(email: string, password: string) {
  return apiRequest<{ user: AuthUser; accessToken: string }>('/api/v1/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
}

export function fetchMe() {
  return get<{ user: AuthUser; memberships: MembershipInfo[] }>('/api/v1/auth/me');
}

export function acceptMembership(orgId: string) {
  return apiRequest<{ member: { status: string } }>(
    `/api/v1/organizations/${orgId}/members/accept`,
    { method: 'POST', body: '{}' },
  );
}

export function myCounters(orgId: string) {
  return get<{ counters: StaffCounter[] }>(`/api/v1/organizations/${orgId}/my/counters`);
}

export function getEventQueue(eventId: string) {
  return get<{ queue: QueueStep[] }>(`/api/v1/events/${eventId}/queue`);
}

export function getCounterCurrent(counterId: string) {
  return get<{ ticket: StaffTicket | null }>(`/api/v1/counters/${counterId}/current`);
}

export function callNext(counterId: string) {
  return apiRequest<{ ticket: StaffTicket; counter: StaffCounter }>(
    `/api/v1/counters/${counterId}/call-next`,
    { method: 'POST', body: '{}' },
  );
}

export function serveTicket(ticketId: string) {
  return apiRequest<{ ticket: StaffTicket }>(`/api/v1/tickets/${ticketId}/serve`, {
    method: 'POST',
    body: '{}',
  });
}

export function recallTicket(ticketId: string) {
  return apiRequest<{ ticket: StaffTicket }>(`/api/v1/tickets/${ticketId}/recall`, {
    method: 'POST',
    body: '{}',
  });
}

export function completeTicket(ticketId: string) {
  return apiRequest<{ ticket: StaffTicket }>(`/api/v1/tickets/${ticketId}/complete`, {
    method: 'POST',
    body: '{}',
  });
}
