import type { Request, Response } from 'express';
import { sendSuccess } from '../lib/apiResponse.js';
import type { TenantContext } from '../middleware/tenantContext.js';
import {
  assignOperator,
  listCounterAssignments,
  listMyCounters,
  revokeAssignment,
} from '../services/assignment.service.js';
import { counterView } from './counter.controller.js';
import { counterAvailability } from '../services/counter.service.js';
import type { CounterDocument } from '../models/counter.model.js';
import type { OperatorAssignmentDocument } from '../models/operatorAssignment.model.js';

function assignmentView(a: OperatorAssignmentDocument) {
  return {
    id: String(a._id),
    counterId: String(a.counterId),
    userId: String(a.userId),
    assignedBy: a.assignedBy ? String(a.assignedBy) : null,
    assignedAt: a.assignedAt,
    status: a.status,
  };
}

/** POST /counters/:counterId/assignments — grant operator↔counter (assignment:manage). */
export async function assignCounterOperator(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const assignment = await assignOperator(
    tenant,
    String(req.params.counterId),
    String(req.body.userId),
    String(req.user!.id),
  );
  sendSuccess(res, { assignment: assignmentView(assignment) }, 201);
}

/** DELETE /counters/:counterId/assignments/:userId — revoke (assignment:manage). */
export async function revokeCounterOperator(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const assignment = await revokeAssignment(
    tenant,
    String(req.params.counterId),
    String(req.params.userId),
    String(req.user!.id),
  );
  sendSuccess(res, { assignment: assignmentView(assignment) });
}

/** GET /organizations/:orgId/my/counters — operator's assigned counters (queue:read). */
export async function getMyCounters(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const counters = await listMyCounters(tenant, String(req.user!.id));
  sendSuccess(res, {
    counters: await Promise.all(
      counters.map(async (c) =>
        counterView(c as CounterDocument, await counterAvailability(tenant, c)),
      ),
    ),
  });
}

/** GET /counters/:counterId/assignments — assignment:manage (UNQU-712 admin console). */
export async function listCounterAssignmentsCtrl(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const rows = await listCounterAssignments(tenant, String(req.params.counterId));
  sendSuccess(res, {
    assignments: rows.map((a) => ({
      ...assignmentView(a as unknown as OperatorAssignmentDocument),
      user: (() => {
        const u = (a as unknown as { userId?: { _id?: unknown; name?: string; email?: string } | unknown }).userId;
        return u && typeof u === 'object' && '_id' in (u as object)
          ? { id: String((u as { _id: unknown })._id), name: (u as { name?: string }).name, email: (u as { email?: string }).email }
          : null;
      })(),
    })),
  });
}
