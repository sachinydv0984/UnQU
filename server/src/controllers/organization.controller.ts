import type { Request, Response } from 'express';
import type { Types } from 'mongoose';
import { sendSuccess } from '../lib/apiResponse.js';
import { Organization } from '../models/organization.model.js';
import { updateOrganizationDetails } from '../services/organization.service.js';
import type { UpdateOrganizationInput } from '../schemas/organization.schema.js';

function orgView(org: {
  _id: Types.ObjectId;
  name: string;
  slug: string;
  status: string;
  createdAt?: Date;
}) {
  return {
    id: String(org._id),
    name: org.name,
    slug: org.slug,
    status: org.status,
    createdAt: org.createdAt,
  };
}

/** GET /organizations/:orgId — any active member (org:read). */
export async function getOrganization(req: Request, res: Response): Promise<void> {
  const organization = await Organization.findById(req.tenant!.organizationId);
  if (!organization) {
    // Tenant context verified the org exists moments ago; treat as gone.
    sendSuccess(res, { organization: null });
    return;
  }
  sendSuccess(res, { organization: orgView(organization) });
}

/** PATCH /organizations/:orgId — ORG_ADMIN only (org:manage). */
export async function updateOrganization(req: Request, res: Response): Promise<void> {
  const input = req.body as UpdateOrganizationInput;
  const organization = await updateOrganizationDetails(req.tenant!.organizationId, input);
  sendSuccess(res, { organization: orgView(organization) });
}
