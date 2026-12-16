import mongoose, { Types } from 'mongoose';
import { HttpError } from '../middleware/errorHandler.js';
import { tenantOrgFilter } from '../lib/tenantScope.js';
import type { TenantContext } from '../middleware/tenantContext.js';
import { Workflow } from '../models/workflow.model.js';
import { Counter } from '../models/counter.model.js';
import { ProcessLog } from '../models/processLog.model.js';
import {
  WorkflowVersion,
  type WorkflowVersionDocument,
} from '../models/workflowVersion.model.js';
import type {
  AddStepInput,
  ReorderStepsInput,
  UpdateStepInput,
} from '../schemas/workflowVersion.schema.js';

/** Shared tenant-scoped latest-state classifier for zero-match mutations. */
async function classifyNoMatch(
  tenant: TenantContext,
  versionId: Types.ObjectId | string,
  stepKey?: string,
) {
  const current = await WorkflowVersion.findOne({
    _id: versionId,
    ...tenantOrgFilter(tenant),
  });
  if (!current) throw notFound();
  if (current.status !== 'DRAFT') {
    throw new HttpError(409, 'VERSION_NOT_DRAFT', 'Only DRAFT workflow versions can be modified');
  }
  if (stepKey !== undefined && !current.steps.some((s) => s.key === stepKey)) {
    throw new HttpError(404, 'STEP_NOT_FOUND', 'Step not found');
  }
  throw new HttpError(409, 'VERSION_UPDATE_CONFLICT', 'Concurrent modification conflict');
}

/**
 * WorkflowVersion step operations (UNQU-304 add, UNQU-305 update,
 * UNQU-306 remove; reorder is UNQU-307).
 *
 * Concurrency contract (owner-approved):
 * - ONE atomic `updateOne`: the filter itself enforces tenant scope, DRAFT
 *   status, AND key-absence (`steps: { $not: { $elemMatch: { key } } }`).
 * - The aggregation pipeline computes `position = max(existing)+1` and
 *   appends the step inside the same write — serialized per document, so
 *   concurrent adds cannot lose updates or duplicate positions.
 * - `matchedCount === 0` is classified by a tenant-scoped refetch:
 *   missing/cross-tenant → 404; non-DRAFT → 409; key present → 409.
 * - Pipeline updates bypass Mongoose casting/validators — the Zod schema
 *   already validated shape; defaults are applied here explicitly.
 */

const notFound = () =>
  new HttpError(404, 'VERSION_NOT_FOUND', 'Workflow version not found');

/**
 * UNQU-309 — counter-assignment validation (BR-WF-02).
 *
 * `step.counterIds` may only reference Counters that exist AND belong to the
 * SAME event as the workflow (which transitively guarantees same-org, since
 * Event is org-owned and tenant-scoped). Counter `status` is deliberately NOT
 * checked: a disabled counter is valid configuration — runtime eligibility
 * (call-next) already rejects disabled counters, and re-enable must not
 * require re-publishing.
 *
 * The two-sided configuration is intentionally NOT synchronized:
 * `step.counterIds` (version side) and `counter.stepKeys` (counter side) are
 * independent admin inputs; runtime eligibility requires BOTH (BR-CO-04).
 */
async function assertCountersInScope(
  tenant: TenantContext,
  eventId: Types.ObjectId,
  counterIds: Types.ObjectId[],
  session?: mongoose.ClientSession,
) {
  const unique = [...new Set(counterIds.map((id) => String(id)))];
  if (unique.length === 0) return;
  const q = Counter.find({
    _id: { $in: unique },
    organizationId: tenant.organizationId,
    eventId,
  }).select('_id');
  const found = session ? await q.session(session).lean() : await q.lean();
  if (found.length !== unique.length) {
    throw new HttpError(
      400,
      'INVALID_COUNTER_REFERENCE',
      'counterIds must reference existing counters of this event',
    );
  }
}

/** Resolve version→workflow (tenant-scoped) for assignment validation. */
async function versionEventId(
  tenant: TenantContext,
  versionId: Types.ObjectId | string,
  session?: mongoose.ClientSession,
): Promise<Types.ObjectId> {
  const vq = WorkflowVersion.findOne({
    _id: versionId,
    ...tenantOrgFilter(tenant),
  }).select('workflowId');
  const version = session ? await vq.session(session) : await vq;
  if (!version) throw notFound();
  const wq = Workflow.findOne({
    _id: version.workflowId,
    ...tenantOrgFilter(tenant),
  }).select('eventId');
  const workflow = session ? await wq.session(session) : await wq;
  if (!workflow) throw notFound();
  return workflow.eventId;
}

function isDuplicateKey(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: number }).code === 11000
  );
}

/** Strip a persisted step subdoc to its permitted cloneable fields. */
function cloneStep(s: {
  key: string;
  name: string;
  position: number;
  estimatedDurationSec: number;
  enabled: boolean;
  counterIds?: Types.ObjectId[];
}) {
  return {
    key: s.key,
    name: s.name,
    position: s.position,
    estimatedDurationSec: s.estimatedDurationSec,
    enabled: s.enabled,
    counterIds: s.counterIds ?? [],
  };
}

/**
 * UNQU-312 — create a new DRAFT version for a workflow (clone).
 *
 * Source resolution (API_DESIGN: "copies current draft or blank"):
 * 1. explicit `sourceVersionId` — must belong to this workflow+tenant;
 * 2. else the workflow's `activeVersionId` (live config) when set;
 * 3. else the latest DRAFT version;
 * 4. else empty steps.
 * `versionNumber = max+1` computed inside a transaction; the unique
 * `(workflowId, versionNumber)` index is the concurrency backstop
 * (11000 → 409). Source version is never mutated; multiple DRAFTs coexist.
 */
export async function createDraftVersion(
  tenant: TenantContext,
  workflowId: Types.ObjectId | string,
  sourceVersionId?: Types.ObjectId | string,
) {
  const session = await mongoose.startSession();
  try {
    const created = await session.withTransaction(async () => {
      const workflow = await Workflow.findOne({
        _id: workflowId,
        ...tenantOrgFilter(tenant),
      }).session(session);
      if (!workflow) {
        throw new HttpError(404, 'WORKFLOW_NOT_FOUND', 'Workflow not found');
      }

      let source: WorkflowVersionDocument | null = null;
      if (sourceVersionId) {
        source = await WorkflowVersion.findOne({
          _id: sourceVersionId,
          workflowId,
          ...tenantOrgFilter(tenant),
        }).session(session);
        if (!source) throw notFound();
      } else if (workflow.activeVersionId) {
        source = await WorkflowVersion.findOne({
          _id: workflow.activeVersionId,
          ...tenantOrgFilter(tenant),
        }).session(session);
      }
      if (!source) {
        source = await WorkflowVersion.findOne({
          workflowId,
          ...tenantOrgFilter(tenant),
          status: 'DRAFT',
        })
          .sort({ versionNumber: -1 })
          .session(session);
      }

      const latest = await WorkflowVersion.findOne({
        workflowId,
        ...tenantOrgFilter(tenant),
      })
        .sort({ versionNumber: -1 })
        .select('versionNumber')
        .session(session);

      const [version] = await WorkflowVersion.create(
        [
          {
            organizationId: tenant.organizationId,
            workflowId,
            versionNumber: (latest?.versionNumber ?? 0) + 1,
            status: 'DRAFT',
            steps: source ? source.steps.map(cloneStep) : [],
          },
        ],
        { session },
      );
      return version;
    });
    return created;
  } catch (err) {
    if (isDuplicateKey(err)) {
      throw new HttpError(409, 'DUPLICATE_KEY', 'Duplicate key violation');
    }
    throw err;
  } finally {
    await session.endSession();
  }
}

export async function addStep(
  tenant: TenantContext,
  versionId: Types.ObjectId | string,
  input: AddStepInput,
) {
  const enabled = input.enabled ?? true;
  const counterIds = [...new Set(input.counterIds ?? [])].map((id) => new Types.ObjectId(id));

  // UNQU-309: validate counter references before the atomic write.
  // Existence/ownership can't go stale (no counter delete; ownership
  // immutable), so the pre-check + guarded write is race-safe.
  if (counterIds.length > 0) {
    const eventId = await versionEventId(tenant, versionId);
    await assertCountersInScope(tenant, eventId, counterIds);
  }

  const filter = {
    _id: versionId,
    ...tenantOrgFilter(tenant),
    status: 'DRAFT',
    steps: { $not: { $elemMatch: { key: input.key } } },
  };

  // position = max(existing positions, default -1) + 1; first step → 0.
  const nextPosition = {
    $add: [
      {
        $reduce: {
          input: { $ifNull: ['$steps', []] },
          initialValue: -1,
          in: { $max: ['$$value', { $ifNull: ['$$this.position', -1] }] },
        },
      },
      1,
    ],
  };

  const appendedStep = {
    key: { $literal: input.key },
    name: { $literal: input.name },
    position: nextPosition,
    estimatedDurationSec: input.estimatedDurationSec,
    enabled,
    counterIds: { $literal: counterIds },
  };

  const pipeline = [
    {
      $set: {
        steps: {
          $concatArrays: [{ $ifNull: ['$steps', []] }, [appendedStep]],
        },
      },
    },
  ];

  const result = await WorkflowVersion.updateOne(filter, pipeline);

  if (result.matchedCount === 0) {
    // Classify deterministically against the latest tenant-scoped state.
    const current = await WorkflowVersion.findOne({
      _id: versionId,
      ...tenantOrgFilter(tenant),
    });
    if (!current) throw notFound();
    if (current.status !== 'DRAFT') {
      throw new HttpError(
        409,
        'VERSION_NOT_DRAFT',
        'Only DRAFT workflow versions can be modified',
      );
    }
    if (current.steps.some((s) => s.key === input.key)) {
      throw new HttpError(409, 'STEP_KEY_TAKEN', 'A step with this key already exists');
    }
    throw new HttpError(409, 'VERSION_UPDATE_CONFLICT', 'Concurrent modification conflict');
  }

  const updated = await WorkflowVersion.findOne({
    _id: versionId,
    ...tenantOrgFilter(tenant),
  });
  if (!updated) throw notFound();
  return updated;
}

/**
 * UNQU-305 — update mutable fields of one embedded step, addressed by its
 * stable `key`. Atomic positional update: the filter carries tenant scope,
 * DRAFT status, AND step-key existence; `arrayFilters` confines the `$set`
 * to the matching element only — the array is never replaced and no
 * document snapshot is saved, so concurrent updates to different fields or
 * steps cannot lose each other (same-field races are last-write-wins).
 */
export async function updateStep(
  tenant: TenantContext,
  versionId: Types.ObjectId | string,
  stepKey: string,
  input: UpdateStepInput,
) {
  // UNQU-309: same counter-reference validation as addStep — counterIds may
  // only name counters of this workflow's event (same-org implied).
  if (input.counterIds !== undefined && input.counterIds.length > 0) {
    const eventId = await versionEventId(tenant, versionId);
    await assertCountersInScope(
      tenant,
      eventId,
      input.counterIds.map((id) => new Types.ObjectId(id)),
    );
  }

  const set: Record<string, unknown> = {};
  if (input.name !== undefined) set['steps.$[s].name'] = input.name;
  if (input.estimatedDurationSec !== undefined) {
    set['steps.$[s].estimatedDurationSec'] = input.estimatedDurationSec;
  }
  if (input.enabled !== undefined) set['steps.$[s].enabled'] = input.enabled;
  if (input.counterIds !== undefined) {
    const deduped = [...new Set(input.counterIds)].map((id) => new Types.ObjectId(id));
    set['steps.$[s].counterIds'] = deduped;
  }

  const result = await WorkflowVersion.updateOne(
    {
      _id: versionId,
      ...tenantOrgFilter(tenant),
      status: 'DRAFT',
      'steps.key': stepKey,
    },
    { $set: set },
    { arrayFilters: [{ 's.key': stepKey }] },
  );

  if (result.matchedCount === 0) {
    await classifyNoMatch(tenant, versionId, stepKey);
  }

  const updated = await WorkflowVersion.findOne({
    _id: versionId,
    ...tenantOrgFilter(tenant),
  });
  if (!updated) throw notFound();
  return updated;
}

/**
 * UNQU-306 — remove one embedded step by stable `key`. Atomic `$pull`
 * guarded by the same tenant + DRAFT + key-existence filter; remaining
 * steps keep their positions (gaps preserved — compaction is UNQU-307).
 * Repeated deletion of an absent step → 404 STEP_NOT_FOUND.
 */
export async function removeStep(
  tenant: TenantContext,
  versionId: Types.ObjectId | string,
  stepKey: string,
) {
  const result = await WorkflowVersion.updateOne(
    {
      _id: versionId,
      ...tenantOrgFilter(tenant),
      status: 'DRAFT',
      'steps.key': stepKey,
    },
    { $pull: { steps: { key: stepKey } } },
  );

  if (result.matchedCount === 0) {
    await classifyNoMatch(tenant, versionId, stepKey);
  }

  const updated = await WorkflowVersion.findOne({
    _id: versionId,
    ...tenantOrgFilter(tenant),
  });
  if (!updated) throw notFound();
  return updated;
}

/**
 * UNQU-307 — reorder embedded steps. The write filter proves the requested
 * keys are an EXACT permutation of the current step set at write time
 * (`$all` presence + equal cardinality + unique keys on both sides), so a
 * stale request can never silently drop a concurrently added/deleted step.
 * The pipeline rebuilds `steps` in requested order, preserving every
 * persisted field via `$filter`+`$mergeObjects` (no read snapshot), and
 * assigns contiguous positions 0..n-1 via `$indexOfArray`.
 */
export async function reorderSteps(
  tenant: TenantContext,
  versionId: Types.ObjectId | string,
  orderedKeys: string[],
) {
  // Empty permutation is only valid for an empty step set — no write needed.
  if (orderedKeys.length === 0) {
    const current = await WorkflowVersion.findOne({
      _id: versionId,
      ...tenantOrgFilter(tenant),
    });
    if (!current) throw notFound();
    if (current.status !== 'DRAFT') {
      throw new HttpError(409, 'VERSION_NOT_DRAFT', 'Only DRAFT workflow versions can be modified');
    }
    if (current.steps.length !== 0) {
      throw new HttpError(409, 'STEP_SET_MISMATCH', 'orderedKeys must be an exact permutation of the current step keys');
    }
    return current;
  }

  const keysLiteral = { $literal: orderedKeys };
  const pipeline = [
    {
      $set: {
        steps: {
          $map: {
            input: keysLiteral,
            as: 'k',
            in: {
              $mergeObjects: [
                {
                  $arrayElemAt: [
                    {
                      $filter: {
                        input: '$steps',
                        as: 's',
                        cond: { $eq: ['$$s.key', '$$k'] },
                      },
                    },
                    0,
                  ],
                },
                { position: { $indexOfArray: [keysLiteral, '$$k'] } },
              ],
            },
          },
        },
      },
    },
  ];

  const result = await WorkflowVersion.updateOne(
    {
      _id: versionId,
      ...tenantOrgFilter(tenant),
      status: 'DRAFT',
      'steps.key': { $all: orderedKeys },
      $expr: { $eq: [{ $size: { $ifNull: ['$steps', []] } }, orderedKeys.length] },
    },
    pipeline,
  );

  if (result.matchedCount === 0) {
    const current = await WorkflowVersion.findOne({
      _id: versionId,
      ...tenantOrgFilter(tenant),
    });
    if (!current) throw notFound();
    if (current.status !== 'DRAFT') {
      throw new HttpError(
        409,
        'VERSION_NOT_DRAFT',
        'Only DRAFT workflow versions can be modified',
      );
    }
    throw new HttpError(
      409,
      'STEP_SET_MISMATCH',
      'orderedKeys must be an exact permutation of the current step keys',
    );
  }

  const updated = await WorkflowVersion.findOne({
    _id: versionId,
    ...tenantOrgFilter(tenant),
  });
  if (!updated) throw notFound();
  return updated;
}

/**
 * UNQU-311 — publish-time validation (BR-WF-02) + DRAFT→PUBLISHED transition.
 *
 * Boundary: this task owns validation + the version status flip +
 * `workflow.activeVersionId` pointer per API_DESIGN (`POST .../publish`:
 * "BR-WF-02 validation; txn flips activeVersionId") and BR-WF-03/BR-X-01
 * (multi-document admin write in a MongoDB transaction).
 *
 * Validation runs against the persisted document INSIDE the transaction —
 * snapshot isolation + write-conflict detection means a concurrent step
 * mutation forces a retry or abort, so the validated state is the published
 * state. Counter-reference existence/ownership is validated here per
 * BR-WF-02 (UNQU-309) — same event as the workflow, inside this txn.
 */
function publishViolations(
  steps: { key: string; position: number; estimatedDurationSec: number; enabled: boolean }[],
): string[] {
  const violations: string[] = [];
  if (steps.length === 0) {
    violations.push('workflow version has no steps');
    return violations;
  }
  if (!steps.some((s) => s.enabled)) {
    violations.push('at least one step must be enabled');
  }
  const seen = new Set<string>();
  for (const s of steps) {
    if (seen.has(s.key)) violations.push(`duplicate step key '${s.key}'`);
    seen.add(s.key);
    if (!(s.estimatedDurationSec > 0)) {
      violations.push(`step '${s.key}' estimatedDurationSec must be > 0`);
    }
  }
  for (let i = 1; i < steps.length; i++) {
    if (steps[i].position <= steps[i - 1].position) {
      violations.push('step positions must be strictly increasing');
      break;
    }
  }
  return violations;
}

export async function publishVersion(
  tenant: TenantContext,
  versionId: Types.ObjectId | string,
  userId: Types.ObjectId | string,
) {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const version = await WorkflowVersion.findOne({
        _id: versionId,
        ...tenantOrgFilter(tenant),
      }).session(session);
      if (!version) throw notFound();
      if (version.status !== 'DRAFT') {
        throw new HttpError(409, 'VERSION_NOT_DRAFT', 'Only DRAFT workflow versions can be published');
      }
      const violations = publishViolations(version.steps);
      // UNQU-309 / BR-WF-02: every counterIds reference across all steps must
      // resolve to a Counter of this workflow's event (same-org implied).
      // Validated INSIDE the txn against persisted state.
      // Workflow lookup once — eventId for counter validation AND the
      // A-17 ProcessLog entry (previousActiveVersionId for audit).
      const workflow = await Workflow.findOne({
        _id: version.workflowId,
        ...tenantOrgFilter(tenant),
      }).session(session).select('eventId activeVersionId');
      const allCounterIds = [
        ...new Set(version.steps.flatMap((s) => s.counterIds.map(String))),
      ];
      if (allCounterIds.length > 0) {
        const found = await Counter.find({
          _id: { $in: allCounterIds },
          organizationId: tenant.organizationId,
          eventId: workflow!.eventId,
        }).session(session).select('_id').lean();
        if (found.length !== allCounterIds.length) {
          violations.push('counterIds must reference existing counters of this event');
        }
      }
      if (violations.length > 0) {
        throw new HttpError(400, 'WORKFLOW_VALIDATION_FAILED', violations.join('; '));
      }
      const res = await WorkflowVersion.updateOne(
        {
          _id: version._id,
          organizationId: tenant.organizationId,
          status: 'DRAFT',
        },
        {
          $set: {
            status: 'PUBLISHED',
            publishedAt: new Date(),
            publishedBy: new Types.ObjectId(String(userId)),
          },
        },
        { session },
      );
      if (res.matchedCount === 0) {
        throw new HttpError(409, 'VERSION_UPDATE_CONFLICT', 'Concurrent modification conflict');
      }
      await Workflow.updateOne(
        { _id: version.workflowId, organizationId: tenant.organizationId },
        { $set: { activeVersionId: version._id } },
        { session },
      );
      // A-17 / UNQU-414: publish audit — same txn as the state change.
      await ProcessLog.create(
        [
          {
            organizationId: tenant.organizationId,
            eventId: workflow?.eventId,
            workflowId: version.workflowId,
            workflowVersionId: version._id,
            action: 'workflow.publish',
            actorType: 'USER',
            actorId: new Types.ObjectId(String(userId)),
            occurredAt: new Date(),
            metadata: {
              fromStatus: 'DRAFT',
              toStatus: 'PUBLISHED',
              versionNumber: version.versionNumber,
              previousActiveVersionId: workflow?.activeVersionId
                ? String(workflow.activeVersionId)
                : null,
            },
          },
        ],
        { session },
      );
    });
  } finally {
    await session.endSession();
  }

  const published = await WorkflowVersion.findOne({
    _id: versionId,
    ...tenantOrgFilter(tenant),
  });
  if (!published) throw notFound();
  return published;
}
