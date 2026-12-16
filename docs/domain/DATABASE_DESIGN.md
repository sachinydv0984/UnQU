# DATABASE_DESIGN.md — UNQU-301 (logical design — no schemas written)

Conventions inherited from DATABASE_SCHEMA.md §1 (verified): `organizationId`
required+indexed on org-owned docs, denormalized for join-free tenant queries,
timestamps everywhere, soft-delete via status, tenant-scoped uniqueness for
org-facing IDs / global for platform-facing IDs.

## Implemented collections (reference — do not redesign)

`users`, `organizations`, `memberships` — see DATABASE_SCHEMA.md §2.
Indexes already verified by tests; unchanged by this design.

## Proposed collections

### `events` — ORG-OWNED
| Field | Type | Req | Notes |
|---|---|---|---|
| organizationId | ObjectId | yes | immutable, indexed |
| name | String | yes | trimmed |
| description | String | no | |
| status | enum | yes | `draft\|active\|archived`, default draft |
| tokenPrefix | String | yes | `[A-Z0-9]{2,8}`, default from org settings at create |
| activeFrom/activeUntil | Date | no | issuance window |
| settings | Mixed | no | skipPolicy, noShowTimeoutSec (A-06/A-07) |
| timestamps | Date | auto | |

Indexes: `(organizationId, status)` — org event list + active-event resolution
(hot path for issuance). Unique `(organizationId, tokenPrefix)`? — **proposal:**
not required; prefix is display-only, uniqueness of tokens comes from sequence.
Actually keep non-unique — two events may share a prefix safely since sequence
is per-event. *(Decision: no unique index — document rationale.)*

### `workflows` — ORG-OWNED
| Field | Type | Req | Notes |
|---|---|---|---|
| organizationId | ObjectId | yes | immutable |
| eventId | ObjectId→events | yes | immutable; same-org verified |
| name | String | yes | |
| status | enum | yes | `draft\|active\|archived` |
| activeVersionId | ObjectId | no | soft pointer; PUBLISHED version only |
| timestamps | | | |

Indexes: `(eventId)` — workflows of an event (small N, single-field ok);
`(eventId, status)` only if list queries filter status — likely yes for
"active workflow of event" → keep `(eventId, status)`.

### `workflowversions` — ORG-OWNED
| Field | Type | Req | Notes |
|---|---|---|---|
| organizationId | ObjectId | yes | immutable denorm |
| workflowId | ObjectId | yes | immutable |
| versionNumber | Int | yes | ≥1, per-workflow sequence |
| status | enum | yes | `DRAFT\|PUBLISHED\|ARCHIVED` |
| publishedAt/publishedBy | Date/ObjectId | no | set at publish |
| steps | [subdoc] | yes | embedded snapshot (ADR-003): `{key*, name, position*, estimatedDurationSec*, enabled*, counterIds[]}` — * = required |
| timestamps | | | |

Indexes: **unique** `(workflowId, versionNumber)`; `(workflowId, status)` —
active-version lookup; `(organizationId)` covered by workflowId path queries
but add `(organizationId, status)` ONLY if org-wide version scans appear —
defer (avoid speculative indexes).
Immutability: PUBLISHED/ARCHIVED reject all field updates (service+schema guard).

### `counters` — ORG-OWNED — **IMPLEMENTED (UNQU-501)**
| Field | Type | Req | Notes |
|---|---|---|---|
| organizationId | ObjectId | yes | immutable |
| eventId | ObjectId | yes | immutable |
| name | String | yes | |
| code | String | yes | org-facing display/code |
| status | enum | yes | `active\|disabled` |
| stepKeys | [String] | no | step keys it may serve |
| timestamps | | | |

Indexes: **unique** `(eventId, code)`; `(eventId, status)` — active counter list.

### `counterassignments` — ORG-OWNED (OperatorAssignment)
| Field | Type | Req | Notes |
|---|---|---|---|
| organizationId | ObjectId | yes | immutable |
| counterId | ObjectId | yes | immutable |
| userId | ObjectId→users | yes | immutable |
| assignedBy | ObjectId | yes | |
| assignedAt | Date | yes | |
| validFrom/validUntil | Date | no | optional window |
| status | enum | yes | `active\|removed` |
| timestamps | | | |

Indexes: `(counterId, userId, status)` — assignment check; `(userId, status)` —
"operator's counters" hot path (UNQU-505/507); `(organizationId, status)` —
org member-counters list. Unique partial `(counterId, userId)` where
`status='active'`? — proposal: prevent duplicate active grants; decide at
UNQU-505 (Membership precedent favors reuse-not-duplicate; either acceptable —
flag for task).

### `tickets` — ORG-OWNED — CENTRAL
| Field | Type | Req | Notes |
|---|---|---|---|
| organizationId | ObjectId | yes | immutable |
| eventId | ObjectId | yes | immutable |
| token | String | yes | `<PREFIX>-<SEQ>` |
| sequence | Long | yes | per-event monotonic |
| workflowVersionId | ObjectId | yes | **immutable pin** |
| customerUserId | ObjectId→users | no | optional registered customer |
| customerRef | String | no | anonymous contact ref (phone/slot) — policy TBD |
| status | enum | yes | ticket state machine |
| currentStepKey | String | yes | key into bound version's steps |
| stepEnteredAt | Date | yes | FIFO ordering component |
| servingStartedAt | Date | no | set on CALLED→SERVING (recommended explicit) |
| issuedAt/completedAt | Date | yes/no | |
| timestamps | | | |

Indexes:
- **unique partial** `(eventId, token)` where `status ∉ {DONE, CANCELLED}` —
  duplicate-active-token prevention (BR-Q-01). Final partial-filter shape at
  UNQU-403.
- `(eventId, currentStepKey, status, stepEnteredAt, sequence)` — call-next +
  position hot path (covers FIFO order + status filter).
- `(customerUserId)` — customer history (UNQU-706); sparse.
- `(organizationId, status, issuedAt)` — org queue stats (UNQU-805) — defer
  creation until analytics task confirms query shape.
- Idempotency: `idempotencyKey` field + unique `(eventId, idempotencyKey)`?
  — proposal for UNQU-412; include field now, index at implementation.

### `processlogs` — ORG-OWNED APPEND-ONLY
| Field | Type | Req | Notes |
|---|---|---|---|
| organizationId | ObjectId | yes | immutable |
| ticketId | ObjectId | no | null for non-ticket config events |
| eventId | ObjectId | no | denormalized for audit queries |
| workflowId/workflowVersionId | ObjectId | no | for config-change entries |
| stepKey/fromStatus/toStatus | String | no | transition detail |
| action | String | yes | e.g. `ticket.call_next`, `workflow.publish` |
| actorType | enum | yes | `USER\|SYSTEM\|CUSTOMER` |
| actorId | ObjectId | no | userId or null for SYSTEM |
| counterId | ObjectId | no | acting counter |
| occurredAt | Date | yes | server time |
| metadata | Mixed | no | |
| timestamps | | | |

Indexes: `(ticketId, occurredAt)`; `(eventId, occurredAt)`;
`(organizationId, occurredAt)` — tenant audit queries. **No update/delete
paths exist anywhere.**

### `sequences` — SYSTEM
| Field | Type | Req | Notes |
|---|---|---|---|
| _id | String | yes | `"event:<eventId>:token"` — embeds tenant parent |
| value | Long | yes | atomic `$inc` only |
| timestamps | | | |

No `organizationId` field — scoping inherited via embedded eventId; the
service must resolve the event inside tenant context before incrementing
(DATABASE_SCHEMA §3 rule, preserved).

## Embed vs. reference decisions

| Decision | Choice | Reason |
|---|---|---|
| WorkflowStep | EMBED in WorkflowVersion | ADR-003: immutable snapshot; single-doc journey read; no orphans |
| Workflow in Event | REFERENCE (`eventId`) | Workflows version independently; multiple per event possible (A-13) |
| Counter↔steps | `stepKeys[]` strings, not refs | Steps live inside versions; keys are stable across versions |
| Ticket↔version | REFERENCE pin | Must survive version archival; immutable pointer |
| ProcessLog actor | `actorId` ObjectId no populate-join | Audit reads tolerate raw ids; join only in reporting |
| Customer | NO collection | ADR-005 token-as-credential |

## Transaction boundaries (which ops need multi-doc atomicity)

| Operation | Docs touched | Txn? |
|---|---|---|
| Publish workflow version | version→PUBLISHED + workflow.activeVersionId + ProcessLog | YES (ADR-008 pattern) |
| Rollback activate | workflow.activeVersionId + ProcessLog | YES |
| Issue ticket | ticket insert + sequence $inc + ProcessLog(first entry) | YES if A-02 resolves to txn; else sequence-then-ticket ordering + idempotency |
| call-next/recall/skip/complete | ticket conditional update + ProcessLog | single-doc update; log in same txn IF A-02 → txn |
| Assign/revoke operator | assignment doc + optional membership re-check + ProcessLog | YES (multi-doc, mirrors UNQU-203) |
| Org bootstrap / member ops | (existing) | YES — already implemented |

## Growth & retention notes (no premature infra)

- `tickets`/`processlogs` grow unbounded — archival/TTL deferred UNQU-910
  (DATABASE_SCHEMA §6); per-event indexes keep hot queries bounded.
- `workflowversions` accumulate per workflow — small docs, low volume.
- No sharding/caching/queues justified by any verified workload — NFR-005
  perf target undefined until load profile known (documented, not solved).
