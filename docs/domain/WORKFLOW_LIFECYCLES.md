# Workflow Lifecycles — RECONSTRUCTED (UNQU-303 closure audit)

> **PROVENANCE NOTICE:** The original `WORKFLOW_LIFECYCLES.md` (UNQU-301
> deliverable) was overwritten with unrelated prompt text before UNQU-303 and
> is **unrecoverable** — the repository has no commits (unborn `master`), no
> backups, and conversation transcripts store tool results, not write
> arguments. This document is a **reconstruction from surviving evidence**
> (ENTITY_CATALOG.md, API_DESIGN.md, BUSINESS_RULES.md, QUEUE_ENGINE.md,
> DOMAIN_MODEL.md, and the implemented UNQU-203/204/205/206/302/303 code).
>
> Tags: **[IMPL]** = verified in shipped code · **[DESIGN]** = stated in
> surviving UNQU-301 docs · **[INFERRED]** = reconstructed reasoning, not
> verbatim original text. Owner should review before treating as canonical.

## 1. Organization — [IMPL]

`pending? → active → suspended`. Only `active` orgs serve tenant requests;
suspension → `403 ORGANIZATION_SUSPENDED` at tenant-context. Status changes
are service-level; lifecycle actor unresolved (ambiguity A-05).
Evidence: `models/organization.model.ts`, `middleware/tenantContext.ts`.

## 2. Membership — [IMPL]

`invited → active → removed` (removed is terminal for access; reinvite reuses
the record → `invited`). Only `active` grants tenant access; `invited`/`removed`
→ uniform 404. Last-active-ORG_ADMIN removal/demotion → `409 LAST_ADMIN`
(transactional, `adminOpsVersion` guard).
Evidence: `models/membership.model.ts`, `services/organization.service.ts`.

## 3. Event — [IMPL]

`draft → active → archived`; archived terminal. Transitions are
status-guarded atomic updates; repeat calls idempotent; invalid →
`409 EVENT_INVALID_TRANSITION`. **BR-EVT-02 deferred:** archive requires zero
non-terminal tickets — unenforceable until tickets exist (UNQU-401+).
Evidence: `services/event.service.ts`, `tests/eventRoutes.test.ts`.

## 4. Workflow — [IMPL]

`draft → active → archived`; archived terminal (PATCH → `409
WORKFLOW_ARCHIVED`, activate → `409`). **A-13 (CONFIRMED):** at most one
`active` workflow per `eventId` — partial unique index `{eventId}` WHERE
`status:'active'` + status-guarded transitions; duplicate → `409
ACTIVE_WORKFLOW_EXISTS`; no auto-deactivation; archiving frees the slot.
Multiple `draft`/`archived` workflows per event permitted.
Evidence: `models/workflow.model.ts`, `services/workflow.service.ts`,
`tests/workflowRoutes.test.ts`.

## 5. WorkflowVersion — [DESIGN + partial IMPL]

`DRAFT → PUBLISHED → ARCHIVED`. Version status is **independent** of parent
workflow status. PUBLISHED/ARCHIVED versions are immutable snapshots
(schema+service guard at publish time — UNQU-311/312). Rollback re-points
`workflow.activeVersionId` to an older PUBLISHED version — the version
document itself does not change state. Exactly one ACTIVE (published-current)
version per workflow via `activeVersionId` soft pointer.
Publish validation (BR-WF-02, [DESIGN]): ≥1 enabled step, all
`estimatedDurationSec > 0`, positions total-ordered, step keys unique,
`counterIds` resolve to same-org Counters.
UNQU-303 implements only the `DRAFT` state + initial v1 creation; publish,
immutability enforcement, and pointer management are UNQU-311/312.
Evidence: `models/workflowVersion.model.ts`, `docs/domain/ENTITY_CATALOG.md`,
`docs/domain/BUSINESS_RULES.md` (BR-WF-02), `docs/domain/API_DESIGN.md`.

## 6. Counter — [DESIGN]

`active ⇄ disabled`. Disable does not corrupt active tickets (REQ-CO-006);
availability is derived, never stored (DS-06). `code` unique per event.
Evidence: `docs/domain/ENTITY_CATALOG.md` §Counter.

## 7. OperatorAssignment — [DESIGN]

`active → removed` (revoke immediate; reassignment policy deferred to
UNQU-505). Requires active OPERATOR-or-higher membership in same org at
assignment time. Evidence: `docs/domain/ENTITY_CATALOG.md` §OperatorAssignment.

## 8. Ticket — [DESIGN]

State machine per `docs/QUEUE_ENGINE.md` §5 (mermaid, survives intact):

```
[*] → WAITING (issue, first enabled step)
WAITING → CALLED (call-next / recall re-arm)
CALLED → SERVING (operator starts service)
CALLED → WAITING (recall / no-show timeout)
SERVING → WAITING (complete → next enabled step)
SERVING → DONE (complete at final step)
WAITING → SKIPPED, CALLED → SKIPPED (skip per rules)
SKIPPED → WAITING (reinstate, optional admin)
WAITING/CALLED/SERVING → CANCELLED (cancel; SERVING = admin override)
DONE/CANCELLED → [*] (terminal)
```

Invariants [DESIGN]: `workflowVersionId` immutable pin; transitions
server-side only; FIFO per step `(stepEnteredAt, sequence)`; position
computed not stored (DS-02); terminal states final. Skip semantics detail =
ambiguity A-06 (open). Implemented in UNQU-401+.

## 9. ProcessLog — [DESIGN]

Append-only audit entries (`action`, `actorType USER|SYSTEM|CUSTOMER`,
`occurredAt` server time); written inside the same transaction as the
mutation it records where multi-doc atomicity applies (DATABASE_DESIGN
transaction table; ticket+log atomicity = ambiguity A-02, resolved at
UNQU-411).

## 10. Sequence — [DESIGN]

Internal per-event monotonic counter for token issuance (`$inc` atomic);
not a lifecycle entity.
