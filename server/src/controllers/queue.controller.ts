import type { Request, Response } from 'express';
import { sendSuccess } from '../lib/apiResponse.js';
import type { TenantContext } from '../middleware/tenantContext.js';
import { getQueueSnapshot } from '../services/queue.service.js';
import { getEventReport } from '../services/analytics.service.js';

/** GET /events/:eventId/queue — queue:read; aggregated WAITING lists per step. */
export async function getEventQueue(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const queue = await getQueueSnapshot(tenant, String(req.params.eventId));
  sendSuccess(res, { queue });
}

/** GET /events/:eventId/report — analytics:read; composed per-event report (UNQU-806). */
export async function getEventReportById(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant as TenantContext;
  const report = await getEventReport(tenant, String(req.params.eventId));
  sendSuccess(res, { report });
}
