import mongoose, { type HydratedDocument, type Types } from 'mongoose';

export const WORKFLOW_STATUSES = ['draft', 'active', 'archived'] as const;
export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

export interface IWorkflow {
  organizationId: Types.ObjectId;
  eventId: Types.ObjectId;
  name: string;
  status: WorkflowStatus;
  /** Soft pointer to the PUBLISHED version — managed by publish/rollback
   *  operations (UNQU-311/312). Never set by UNQU-303 CRUD. */
  activeVersionId?: Types.ObjectId;
}

export type WorkflowDocument = HydratedDocument<IWorkflow>;

const workflowSchema = new mongoose.Schema<IWorkflow>(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      immutable: true,
    },
    eventId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Event',
      required: true,
      immutable: true,
    },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    status: {
      type: String,
      enum: { values: [...WORKFLOW_STATUSES], message: 'Invalid workflow status' },
      default: 'draft',
    },
    activeVersionId: { type: mongoose.Schema.Types.ObjectId },
  },
  { timestamps: true },
);

// "Workflows of an event" list path (DATABASE_DESIGN).
workflowSchema.index({ eventId: 1, status: 1 });
// A-13: at most ONE active workflow per event — database-level enforcement.
// eventId is a globally unique ObjectId, so this scopes correctly per event.
workflowSchema.index(
  { eventId: 1 },
  { unique: true, partialFilterExpression: { status: 'active' }, name: 'one_active_workflow_per_event' },
);

export const Workflow =
  (mongoose.models.Workflow as mongoose.Model<IWorkflow> | undefined) ??
  mongoose.model<IWorkflow>('Workflow', workflowSchema);
