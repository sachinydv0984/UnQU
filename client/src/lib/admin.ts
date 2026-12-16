import { apiRequest, get } from './api';
import type { StaffCounter, MembershipInfo } from './staff';

/**
 * UNQU-712 — admin console API surface. Types mirror verified backend
 * contracts (eventView / workflowView / versionView / counterView /
 * memberView / assignmentView / orgView).
 */

export interface AdminOrganization {
  id: string;
  name: string;
  slug: string;
  status: string;
  createdAt?: string;
}

export interface AdminEvent {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  status: 'draft' | 'active' | 'archived';
  tokenPrefix: string;
  activeFrom: string | null;
  activeUntil: string | null;
  settings: Record<string, unknown> | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface WorkflowStep {
  key: string;
  name: string;
  position: number;
  estimatedDurationSec: number;
  enabled: boolean;
  counterIds: string[];
}

export interface WorkflowVersion {
  id: string;
  organizationId: string;
  workflowId: string;
  versionNumber: number;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  publishedAt: string | null;
  publishedBy: string | null;
  steps: WorkflowStep[];
  createdAt?: string;
  updatedAt?: string;
}

export interface AdminWorkflow {
  id: string;
  organizationId: string;
  eventId: string;
  name: string;
  status: 'draft' | 'active' | 'archived';
  activeVersionId: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface WorkflowDetail {
  workflow: AdminWorkflow;
  versions: WorkflowVersion[];
}

export interface CounterAssignment {
  id: string;
  counterId: string;
  userId: string;
  assignedBy: string | null;
  assignedAt: string | null;
  status: string;
  user: { id: string; name?: string; email?: string } | null;
}

export interface OrgMember {
  id: string;
  userId: string;
  role: 'ORG_ADMIN' | 'OPERATOR';
  status: 'invited' | 'active' | 'removed';
  invitedAt: string | null;
  createdAt?: string;
  user?: { id: string; name?: string; email?: string };
}

// --- Organization ---
export const getOrganization = (orgId: string) =>
  get<{ organization: AdminOrganization | null }>(`/api/v1/organizations/${orgId}`);

export const updateOrganization = (orgId: string, body: { name?: string }) =>
  apiRequest<{ organization: AdminOrganization }>(`/api/v1/organizations/${orgId}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });

// --- Events ---
export const listEvents = (orgId: string, status?: string) =>
  get<{ events: AdminEvent[] }>(
    `/api/v1/organizations/${orgId}/events${status ? `?status=${status}` : ''}`,
  );

export const createEvent = (orgId: string, body: Record<string, unknown>) =>
  apiRequest<{ event: AdminEvent }>(`/api/v1/organizations/${orgId}/events`, {
    method: 'POST',
    body: JSON.stringify(body),
  });

export const getEvent = (eventId: string) =>
  get<{ event: AdminEvent }>(`/api/v1/events/${eventId}`);

export const updateEvent = (eventId: string, body: Record<string, unknown>) =>
  apiRequest<{ event: AdminEvent }>(`/api/v1/events/${eventId}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });

export const activateEvent = (eventId: string) =>
  apiRequest<{ event: AdminEvent }>(`/api/v1/events/${eventId}/activate`, {
    method: 'POST',
    body: '{}',
  });

export const archiveEvent = (eventId: string) =>
  apiRequest<{ event: AdminEvent }>(`/api/v1/events/${eventId}/archive`, {
    method: 'POST',
    body: '{}',
  });

// --- Workflows ---
export const listEventWorkflows = (eventId: string, status?: string) =>
  get<{ workflows: AdminWorkflow[] }>(
    `/api/v1/events/${eventId}/workflows${status ? `?status=${status}` : ''}`,
  );

export const createEventWorkflow = (eventId: string, name: string) =>
  apiRequest<{ workflow: AdminWorkflow }>(`/api/v1/events/${eventId}/workflows`, {
    method: 'POST',
    body: JSON.stringify({ name }),
  });

export const getWorkflow = (workflowId: string) =>
  get<WorkflowDetail>(`/api/v1/workflows/${workflowId}`);

export const updateWorkflow = (workflowId: string, name: string) =>
  apiRequest<{ workflow: AdminWorkflow }>(`/api/v1/workflows/${workflowId}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  });

export const activateWorkflow = (workflowId: string, versionId?: string) =>
  apiRequest<{ workflow: AdminWorkflow }>(`/api/v1/workflows/${workflowId}/activate`, {
    method: 'POST',
    body: JSON.stringify(versionId ? { versionId } : {}),
  });

export const archiveWorkflow = (workflowId: string) =>
  apiRequest<{ workflow: AdminWorkflow }>(`/api/v1/workflows/${workflowId}/archive`, {
    method: 'POST',
    body: '{}',
  });

export const createWorkflowVersion = (workflowId: string, sourceVersionId?: string) =>
  apiRequest<{ version: WorkflowVersion }>(`/api/v1/workflows/${workflowId}/versions`, {
    method: 'POST',
    body: JSON.stringify(sourceVersionId ? { sourceVersionId } : {}),
  });

// --- Workflow versions / steps (DRAFT only) ---
export const addStep = (versionId: string, body: Record<string, unknown>) =>
  apiRequest<{ version: WorkflowVersion }>(`/api/v1/workflowversions/${versionId}/steps`, {
    method: 'POST',
    body: JSON.stringify(body),
  });

export const updateStep = (versionId: string, stepKey: string, body: Record<string, unknown>) =>
  apiRequest<{ version: WorkflowVersion }>(
    `/api/v1/workflowversions/${versionId}/steps/${encodeURIComponent(stepKey)}`,
    { method: 'PATCH', body: JSON.stringify(body) },
  );

export const removeStep = (versionId: string, stepKey: string) =>
  apiRequest<{ version: WorkflowVersion }>(
    `/api/v1/workflowversions/${versionId}/steps/${encodeURIComponent(stepKey)}`,
    { method: 'DELETE' },
  );

export const reorderSteps = (versionId: string, orderedKeys: string[]) =>
  apiRequest<{ version: WorkflowVersion }>(
    `/api/v1/workflowversions/${versionId}/steps/order`,
    { method: 'PUT', body: JSON.stringify({ orderedKeys }) },
  );

export const publishVersion = (versionId: string) =>
  apiRequest<{ version: WorkflowVersion }>(`/api/v1/workflowversions/${versionId}/publish`, {
    method: 'POST',
    body: '{}',
  });

// --- Counters ---
export const listEventCounters = (eventId: string) =>
  get<{ counters: StaffCounter[] }>(`/api/v1/events/${eventId}/counters`);

export const createCounter = (eventId: string, body: Record<string, unknown>) =>
  apiRequest<{ counter: StaffCounter }>(`/api/v1/events/${eventId}/counters`, {
    method: 'POST',
    body: JSON.stringify(body),
  });

export const getCounter = (counterId: string) =>
  get<{ counter: StaffCounter }>(`/api/v1/counters/${counterId}`);

export const updateCounter = (counterId: string, body: Record<string, unknown>) =>
  apiRequest<{ counter: StaffCounter }>(`/api/v1/counters/${counterId}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });

export const listCounterAssignments = (counterId: string) =>
  get<{ assignments: CounterAssignment[] }>(`/api/v1/counters/${counterId}/assignments`);

export const assignOperator = (counterId: string, userId: string) =>
  apiRequest<{ assignment: CounterAssignment }>(`/api/v1/counters/${counterId}/assignments`, {
    method: 'POST',
    body: JSON.stringify({ userId }),
  });

export const revokeAssignment = (counterId: string, userId: string) =>
  apiRequest<{ assignment: CounterAssignment }>(
    `/api/v1/counters/${counterId}/assignments/${userId}`,
    { method: 'DELETE' },
  );

// --- Members ---
export const listMembers = (orgId: string) =>
  get<{ members: OrgMember[] }>(`/api/v1/organizations/${orgId}/members`);

export const inviteMember = (orgId: string, userId: string, role?: string) =>
  apiRequest<{ member: OrgMember }>(`/api/v1/organizations/${orgId}/members`, {
    method: 'POST',
    body: JSON.stringify(role ? { userId, role } : { userId }),
  });

export const updateMemberRole = (orgId: string, userId: string, role: string) =>
  apiRequest<{ member: OrgMember }>(`/api/v1/organizations/${orgId}/members/${userId}`, {
    method: 'PATCH',
    body: JSON.stringify({ role }),
  });

export const removeMember = (orgId: string, userId: string) =>
  apiRequest<{ member: OrgMember }>(`/api/v1/organizations/${orgId}/members/${userId}`, {
    method: 'DELETE',
  });

export type { MembershipInfo };
