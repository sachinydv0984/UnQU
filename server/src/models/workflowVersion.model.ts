import mongoose, { type HydratedDocument, type Types } from 'mongoose';

// Version lifecycle is INDEPENDENT of workflow status (UNQU-303 scope note):
// publish/archive of versions belongs to UNQU-311/312.
export const WORKFLOW_VERSION_STATUSES = ['DRAFT', 'PUBLISHED', 'ARCHIVED'] as const;
export type WorkflowVersionStatus = (typeof WORKFLOW_VERSION_STATUSES)[number];

/** Embedded step value object (ADR-003 / A-01) — no WorkflowStep collection. */
export interface IWorkflowStep {
  key: string;
  name: string;
  position: number;
  estimatedDurationSec: number;
  enabled: boolean;
  counterIds: Types.ObjectId[];
}

export interface IWorkflowVersion {
  organizationId: Types.ObjectId;
  workflowId: Types.ObjectId;
  versionNumber: number;
  status: WorkflowVersionStatus;
  publishedAt?: Date;
  publishedBy?: Types.ObjectId;
  steps: IWorkflowStep[];
}

export type WorkflowVersionDocument = HydratedDocument<IWorkflowVersion>;

const stepSchema = new mongoose.Schema<IWorkflowStep>(
  {
    key: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    position: { type: Number, required: true, min: 0 },
    estimatedDurationSec: { type: Number, required: true, min: 0 },
    enabled: { type: Boolean, required: true, default: true },
    counterIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Counter' }],
  },
  { _id: false },
);

const workflowVersionSchema = new mongoose.Schema<IWorkflowVersion>(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      immutable: true,
    },
    workflowId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workflow',
      required: true,
      immutable: true,
    },
    versionNumber: { type: Number, required: true, min: 1 },
    status: {
      type: String,
      enum: { values: [...WORKFLOW_VERSION_STATUSES], message: 'Invalid version status' },
      default: 'DRAFT',
    },
    publishedAt: { type: Date },
    publishedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    steps: { type: [stepSchema], required: true, default: [] },
  },
  { timestamps: true },
);

// Version numbers unique within a workflow (DATABASE_DESIGN).
workflowVersionSchema.index({ workflowId: 1, versionNumber: 1 }, { unique: true });
// Active-version lookup path (UNQU-312 publish/rollback).
workflowVersionSchema.index({ workflowId: 1, status: 1 });

export const WorkflowVersion =
  (mongoose.models.WorkflowVersion as mongoose.Model<IWorkflowVersion> | undefined) ??
  mongoose.model<IWorkflowVersion>('WorkflowVersion', workflowVersionSchema);
