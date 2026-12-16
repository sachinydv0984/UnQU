# QUEUE_DOMAIN_MODEL.md — UNQU-401 deliverable

> **Status:** DESIGN — approved for implementation by UNQU-402+.
> Consolidates and makes implementation-ready the queue-domain design already
> distributed across `QUEUE_ENGINE.md`, `ENTITY_CATALOG.md`,
> `DATABASE_DESIGN.md`, `ENTITY_RELATIONSHIPS.md`, `BUSINESS_RULES.md`,
> `API_DESIGN.md`, and `WORKFLOW_LIFECYCLES.md`. Where those documents already
> decided a question, this document cites them rather than re-deciding.
> Tags: **[REQ]** requirement-backed · **[ADR/IMPL]** existing architecture ·
> **[ENG]** engineering recommendation · **[OPEN]** unresolved product decision.

---

## 1. Requirement inventory

| Requirement | Source | Domain implication | Design decision | Status |
|---|---|---|---|---|
| REQ-WF-008 ticket binds version at issuance | PRODUCT_REQUIREMENTS | `Ticket.workflowVersionId` immutable pin | Ticket stores pin; engine resolves steps from bound version only | CONFIRMED |
| DS-04 pin survives pointer moves | REQUIREMENTS_TRACEABILITY | No "current version" lookups for existing tickets | Pin + bound-version step resolution | CONFIRMED |
| REQ-WF-009 edits never alter active-ticket journeys | PRODUCT_REQUIREMENTS | Bound version is immutable snapshot | No migration by default (UNQU-313 owns exceptions) | CONFIRMED |
| REQ-QM-001/002 token `<PREFIX>-<SEQ>` per event, unique among active | QUEUE_ENGINE §3 | `token`+`sequence` fields; unique partial index | Per-event `sequences` doc `$inc` | CONFIRMED |
| REQ-QM-003 FIFO per step `(stepEnteredAt, sequence)` | QUEUE_ENGINE §4 | No stored position | Position = computed count query (DS-02) | CONFIRMED |
| REQ-QM-006 validated state machine only | QUEUE_ENGINE §5 | Single transition authority | `queue.service` + status-guarded writes | CONFIRMED |
| REQ-QM-007 every transition audited | ENTITY_CATALOG ProcessLog | ProcessLog per transition, same logical op | Append-only collection | CONFIRMED |
| REQ-QM-008/009 no double-assignment under concurrency | QUEUE_ENGINE §9 | Atomic conditional updates | `findOneAndUpdate {status:'WAITING'}` claim | CONFIRMED |
| REQ-QM-010/011 times server-computed | QUEUE_ENGINE §8 | `stepEnteredAt`, `servingStartedAt`, `completedAt` | Explicit fields on Ticket | CONFIRMED |
| REQ-WF-011/CO-007 config changes audited | ENTITY_CATALOG | ProcessLog nullable ticketId + workflowId/versionId | One collection, two entry shapes | CONFIRMED |
| REQ-WF-012 ≥1 active version before issuance | PRODUCT_REQUIREMENTS | Issue-time guard | `NO_ACTIVE_VERSION` error path | CONFIRMED |
| REQ-QM-012 idempotent issuance | QUEUE_ENGINE §3, UNQU-412 | `idempotencyKey` on Ticket | Field now; unique index at UNQU-412 | DEFERRED index |
| A-02 transition+log atomicity | AMBIGUITY_REGISTER | Ticket update + ProcessLog insert | Replica-set txn available (ADR-008); **final decision UNQU-411** | OPEN → UNQU-411 |
| A-06 skip semantics | AMBIGUITY_REGISTER | SKIPPED edge behavior | Per-event `skipPolicy`; **UNQU-408** | OPEN → UNQU-408 |
| A-07 stale SERVING recovery | AMBIGUITY_REGISTER | No-show sweeper | Manual recall MVP; sweeper post-MVP | DEFERRED |
| QueueEntry entity? | task prompt vs ENTITY_CATALOG | — | **NO separate collection** — see §3 | CONFIRMED (existing decision) |

**Blocking ambiguities: none.** All OPEN items are owned by named downstream
tasks and do not change entity shape.

---

## 2. Entity responsibilities

### 2.1 Ticket — ORG-OWNED, CENTRAL AGGREGATE [REQ/ADR]

One customer's place in one event's queue. Owns the complete service journey:
identity (token/sequence), version pin, current step, state, and timestamps.
It is **not** split into "queue position" vs "service record" — position is
derived (§4), history lives in ProcessLog.

### 2.2 QueueEntry — **NOT AN ENTITY** [ADR — existing decision]

`ENTITY_CATALOG` explicitly excludes Queue/WaitingRoom: *"Queue state = derived
from Tickets; no separate state to store."* A ticket's "entry" into a step is
fully described by `(currentStepKey, status=WAITING, stepEnteredAt)` on the
Ticket itself; FIFO ordering needs no auxiliary record; step transitions are
Ticket field updates + ProcessLog rows. Introducing QueueEntry would create a
second source of truth for "which step is the ticket on" — rejected.
**UNQU-401 confirms this decision; no collection, no fields.**

### 2.3 ProcessLog — ORG-OWNED, APPEND-ONLY [REQ]

Immutable audit trail for **both** queue transitions and workflow/counter
config changes (REQ-WF-011, REQ-CO-007). Written only by services; never
updated or deleted by application flows. Not a substitute for Ticket state —
it records *that* transitions happened, never *what is*.

### 2.4 Sequence — SYSTEM [ADR]

Per-event monotonic counter (`_id="event:<eventId>:token"`), `$inc`-only.
Exists solely for token issuance; no `organizationId` (scope embedded in key;
tenant resolution happens before increment — DATABASE_SCHEMA §3).

---

## 3. Relationship & cardinality model

```mermaid
erDiagram
    Organization ||--o{ Event : owns
    Organization ||--o{ Workflow : owns
    Event ||--o{ Workflow : groups
    Workflow ||--o{ WorkflowVersion : versions
    Workflow ||--o| WorkflowVersion : "activeVersionId →"
    Event ||--o{ Ticket : issues
    WorkflowVersion ||--o{ Ticket : "pins (immutable)"
    Ticket ||--o{ ProcessLog : "audits"
    Event ||--|| Sequence : "token counter"
```

| Relationship | Cardinality | Direction | Required | Tenant scope | Delete/archive behavior |
|---|---|---|---|---|---|
| Org→Event/Workflow/Ticket/ProcessLog | 1:N | parent→child via `organizationId` | yes | denormalized on every child | status-only; never hard delete |
| Event→Workflow | 1:N | `eventId` | yes | same org enforced at write | workflow `archived` terminal |
| Workflow→WorkflowVersion | 1:N | `workflowId` | yes | same org | version `ARCHIVED`; PUBLISHED immutable |
| Workflow→active version | 1:0..1 soft pointer | `activeVersionId` | optional until publish | same workflow only | re-pointable (rollback) |
| Event→Ticket | 1:N | `eventId` | yes | denorm `organizationId` | terminal status; retention UNQU-910 |
| WorkflowVersion→Ticket | 1:N | `workflowVersionId` | yes | pin orgId == ticket orgId at issue | **pin never changes** |
| Ticket→ProcessLog | 1:N | `ticketId` | yes for ticket events | denorm `organizationId` | append-only, never deleted |
| Event→Sequence | 1:1 per kind | embedded in `_id` | yes | resolved in tenant ctx first | monotonic, never reset |

Referential integrity = service-layer scoped lookups (no FK) — established
UNQU-203/206 pattern; every child write resolves its parent inside
`req.tenant` before insert.

---

## 4. Queue position — computed, never stored [REQ/DS-02]

`position(ticket, step)` = count of Tickets `{eventId, currentStepKey=step,
status:'WAITING'}` ordered before it by `(stepEnteredAt, sequence)`. Served by
the compound index in §8. No `QueueEntry`, no `position` field, no rank
maintenance — skip/recall/reorder cannot drift because nothing is stored.

---

## 5. Lifecycles

### 5.1 Ticket state machine [REQ-QM-006 — from QUEUE_ENGINE §5]

```mermaid
stateDiagram-v2
    [*] --> WAITING : issue (first enabled step)
    WAITING --> CALLED : call-next
    CALLED --> SERVING : operator starts service
    CALLED --> WAITING : recall / no-show
    SERVING --> WAITING : complete → next enabled step
    SERVING --> DONE : complete at final step
    WAITING --> SKIPPED : skip (per skipPolicy — UNQU-408)
    CALLED --> SKIPPED : skip
    SKIPPED --> WAITING : reinstate (admin, optional)
    WAITING --> CANCELLED : cancel
    CALLED --> CANCELLED : cancel
    SERVING --> CANCELLED : cancel (admin override)
    DONE --> [*]
    CANCELLED --> [*]
```

- **Fields per transition:** `status`, `currentStepKey` (advance only),
  `stepEnteredAt` (re-entry), `servingStartedAt` (→SERVING), `completedAt`
  (→DONE). Terminal = DONE|CANCELLED.
- **Actor authority:** WAITING↔CALLED↔SERVING = `queue:operate` +
  OperatorAssignment on the acting counter (UNQU-505/507); cancel =
  `queue:operate` or admin per UNQU-409 spec; reinstate = admin.
- **Atomicity:** every transition = one status-guarded `findOneAndUpdate`
  (`{_id, status:<from>}` → `{status:<to>, …fields}`) + ProcessLog insert —
  A-02 decides whether the pair runs in a transaction (UNQU-411).
- SKIPPED semantics detail = A-06 → UNQU-408; the *state* and edges are fixed
  here, the *policy* is not.

### 5.2 ProcessLog — no lifecycle [REQ]

Append-only: `INSERT` only. No status field, no updates, no deletes. Entries
are immutable facts (`occurredAt` server time).

### 5.3 Sequence — no lifecycle [ADR]

Counter document; `$inc` is the only mutation.

---

## 6. WorkflowVersion pinning — critical design [REQ-WF-008/009, DS-04]

### 6.1 Mechanics

- At issuance the service reads `workflow.activeVersionId` **inside the issue
  transaction** and stores it on `Ticket.workflowVersionId` — immutable
  thereafter (service guard + schema `immutable: true`).
- The engine resolves steps **only** from `Ticket.workflowVersionId`'s
  version document — never from `workflow.activeVersionId`.
- Rollback (`activate {versionId}`) re-points the pointer; existing tickets
  keep their pin and finish on their bound version. New tickets bind whatever
  version is active *at their issuance commit*.

### 6.2 Race: issuance vs pointer flip

Both operations are single-purpose transactions:

- **Issue:** txn reads `Workflow.activeVersionId` (snapshot) → validates
  PUBLISHED + ≥1 enabled step (BR-WF-02 already guaranteed at publish) →
  `$inc` sequence → insert Ticket+pin → insert ProcessLog.
- **Activate/rollback:** single conditional `findOneAndUpdate` on Workflow.
- **Publish:** txn (UNQU-311) flips version status + pointer together.

Serializations are always coherent: a ticket binds the version that was active
when its transaction's snapshot was taken — i.e., the version live at commit
time under snapshot isolation. A pointer flip committing mid-issue either
precedes the snapshot (new version bound — correct) or follows it (old version
bound — also correct: it *was* active at issuance). No torn state is possible
because the pin is written once, atomically, with the ticket.

### 6.3 Enumerated cases

| Case | Behavior |
|---|---|
| Issue while active | binds `activeVersionId`; status WAITING at first enabled step |
| Issue ∥ rollback/publish | binds whichever pointer the txn snapshot saw — both valid |
| Issue, no active version (`activeVersionId` unset or workflow `draft`) | `409 NO_ACTIVE_VERSION` (REQ-WF-012) |
| Issue after workflow `archived` | `409 WORKFLOW_ARCHIVED` (status guard in issue filter) |
| Tickets after rollback | unchanged — bound version still PUBLISHED, still resolvable |
| Tickets after new publish | unchanged — pin immutable |
| Tickets after workflow archive | tickets are org/event-scoped facts; archive does not rewrite them (BR-EVT-02-style guard for *new* issuance is the event/workflow status check) |

### 6.4 What UNQU-312 already guarantees

Pointer only ever references a PUBLISHED version of the same workflow
(`activateWorkflowVersion`); publish sets it atomically with the status flip.
The pin therefore can never dangle to a DRAFT/foreign/archived version —
issuance re-validates `status==='PUBLISHED'` anyway (defense in depth).

---

## 7. MongoDB schema specification (implementation-ready)

### `tickets`

| Field | Type | Req | Default | Validation / mutability | Index |
|---|---|---|---|---|---|
| organizationId | ObjectId→orgs | yes | — | immutable, server-set | compound (below) |
| eventId | ObjectId→events | yes | — | immutable | `(eventId, currentStepKey, status, stepEnteredAt, sequence)` |
| token | String | yes | — | `<PREFIX>-<SEQ>`; unique partial active | unique partial `(eventId, token)` WHERE status ∉ {DONE,CANCELLED} |
| sequence | Long | yes | — | per-event monotonic | in FIFO index |
| workflowVersionId | ObjectId→workflowversions | yes | — | **immutable pin** | resolved at issue only |
| customerUserId | ObjectId→users | no | null | optional registered customer | sparse `(customerUserId)` |
| customerRef | String | no | null | anonymous contact ref — policy TBD (A-03) | none |
| idempotencyKey | String | no | null | client retry key (UNQU-412) | unique `(eventId, idempotencyKey)` at UNQU-412 |
| status | enum | yes | WAITING | `WAITING\|CALLED\|SERVING\|DONE\|CANCELLED\|SKIPPED` | in FIFO + stats indexes |
| currentStepKey | String | yes | first enabled | key into bound version | in FIFO index |
| stepEnteredAt | Date | yes | issuedAt | reset on each step entry | FIFO order component |
| servingStartedAt | Date | no | null | set CALLED→SERVING | — |
| issuedAt | Date | yes | now | — | `(organizationId, status, issuedAt)` deferred UNQU-805 |
| completedAt | Date | no | null | set →DONE | — |
| createdAt/updatedAt | Date | yes | now | timestamps | — |

### `processlogs`

| Field | Type | Req | Notes |
|---|---|---|---|
| organizationId | ObjectId | yes | immutable, server-set |
| ticketId | ObjectId | no | null for config-change entries |
| eventId | ObjectId | no | denormalized for audit queries |
| workflowId / workflowVersionId | ObjectId | no | config-change entries (REQ-WF-011) |
| stepKey / fromStatus / toStatus | String | no | transition detail |
| action | String | yes | `ticket.call_next`, `workflow.publish`, … |
| actorType | enum | yes | `USER\|SYSTEM\|CUSTOMER` |
| actorId | ObjectId | no | null for SYSTEM |
| counterId | ObjectId | no | acting counter |
| occurredAt | Date | yes | server time |
| metadata | Mixed | no | bounded payloads only |
| createdAt | Date | yes | timestamps (no updatedAt semantics — append-only) |

### `sequences`

`_id: "event:<eventId>:token"`, `value: Long`, timestamps. `$inc` only.

---

## 8. Index & constraint specification

| Index | Unique? | Partial? | Supports | Migration |
|---|---|---|---|---|
| tickets `(eventId, token)` | yes | `status ∉ {DONE,CANCELLED}` | BR-Q-01 active-token uniqueness | new collection — none |
| tickets `(eventId, currentStepKey, status, stepEnteredAt, sequence)` | no | — | call-next candidate scan + position count — **hot path, mandatory** | — |
| tickets `(customerUserId)` | no | sparse | customer history (UNQU-706) | — |
| tickets `(eventId, idempotencyKey)` | yes | non-null | UNQU-412 idempotent issue | add at UNQU-412 |
| tickets `(organizationId, status, issuedAt)` | no | — | org stats UNQU-805 | **deferred** — create only when query lands |
| processlogs `(ticketId, occurredAt)` | no | — | per-ticket history | — |
| processlogs `(eventId, occurredAt)` | no | — | per-event audit | — |
| processlogs `(organizationId, occurredAt)` | no | — | tenant audit | — |
| sequences `_id` | yes (PK) | — | atomic `$inc` | — |

No index proposed without a named query/invariant above.

---

## 9. Transaction & consistency matrix

| Operation | Docs | Txn? | Invariant | Failure behavior |
|---|---|---|---|---|
| Issue ticket | Workflow read + Sequence `$inc` + Ticket + ProcessLog | **YES** (multi-doc; A-02 pattern, ADR-008) | pin==active at commit; token unique; sequence consumed once | abort → no ticket, no log, sequence gap acceptable (monotonic, gaps OK) |
| Workflow publish | (UNQU-311 — done) | YES | status+pointer atomic | implemented |
| Activate/rollback | Workflow only | single-doc conditional | pointer→PUBLISHED same-workflow | 409 guards |
| call-next | Ticket claim (`{status:WAITING}` guard) + ProcessLog | claim single-doc; **log pairing = A-02 → UNQU-411** | exactly one winner per ticket | loser re-queries next candidate; QUEUE_EMPTY |
| recall/skip/complete/cancel | Ticket conditional update + ProcessLog | same as above | from-state guard | INVALID_TRANSITION 409 |
| Reinstate | Ticket + ProcessLog | same | SKIPPED→WAITING only | — |
| Clone/publish interactions | (UNQU-311/312 — done) | YES | verified | — |

Retry policy: idempotent reads; writes rely on state-guard filters, not blind
retries; 11000 → 409 per convention.

---

## 10. Security & tenant isolation

- Every org-owned doc carries immutable server-set `organizationId`; all
  queries include `tenantOrgFilter` — same convention as UNQU-205+.
- Issuance resolves Event→Workflow→Version inside tenant context; a
  foreign/missing id → uniform 404, never existence leak.
- `token` is the **public credential** (ADR-005): unguessable
  `<PREFIX>-<SEQ>` scoped to event; customer lookup endpoints (UNQU-705)
  authorize by token possession, not membership. `customerUserId` optional.
- Staff queue ops: `queue:operate` permission **plus** OperatorAssignment on
  the acting counter covering the ticket's `currentStepKey` — object-level
  check, not just role (REQ-QM-014).
- ProcessLog writes are service-internal only; reads gated `analytics:read`/
  audit views (ORG_ADMIN). `actorId` raw ObjectId — no populate-join treated
  as authorization.
- Error responses never expose whether a foreign tenant's ticket/version
  exists (uniform 404 convention preserved).

---

## 11. API & service boundaries (proposed — API_DESIGN §queue engine)

| Operation | Service | Boundary |
|---|---|---|
| Issue ticket | `ticket.service` | event-scoped route; idempotency key; →201 ticket+token |
| Get/track ticket | `ticket.service` | token credential (customer) or `ticket:read` (staff) |
| List queue snapshot | `queue.service` | `queue:read` + tenant; aggregated WAITING per step |
| call-next | `queue.service` | `queue:operate` + counter assignment; atomic claim |
| serve/complete/recall/skip/cancel/reinstate | `queue.service` | state machine + assignment check + ProcessLog |
| Process history | `ticket.service`/audit | `analytics:read` |

All writes follow `requireAuth → validate → tenantContext(parent-resolved)
→ requirePermission → controller → service`, error envelope conventions,
`INVALID_TRANSITION`/`QUEUE_EMPTY`/`NO_ACTIVE_VERSION` codes per API_DESIGN.

---

## 12. Downstream dependency mapping

| Task | Consumes from UNQU-401 |
|---|---|
| UNQU-402/403 | Ticket+Sequence schemas, issue txn, token format |
| UNQU-404 | FIFO index + computed position |
| UNQU-405–409 | State machine, transition guards, ProcessLog writes |
| UNQU-410 | Bound-version step resolution (§6) |
| UNQU-411 | A-02 final atomicity decision + concurrency tests |
| UNQU-412 | `idempotencyKey` field (index then) |
| UNQU-414 | ProcessLog for config changes (REQ-WF-011) — **note:** publish/rollback currently write no ProcessLog; wiring belongs here or UNQU-414 |
| UNQU-501/505/507 | Counter + OperatorAssignment (separate entities, unchanged) |
| UNQU-313 | Pin semantics make "tickets finish on bound version" the default; migration tool is its scope |
| UNQU-705/806 | Token credential + customer history index |
| UNQU-805/910 | Stats index + retention (deferred indexes documented) |

---

## 13. Architectural critique (hostile review)

- **Duplicate truth risk:** none — position computed, step state on Ticket,
  history in ProcessLog. QueueEntry rejection prevents a second position
  source.
- **Unbounded growth:** tickets/processlogs grow forever — accepted, UNQU-910
  owns archival; per-event indexes bound hot queries.
- **ProcessLog without ticketId for config events:** nullable refs are
  deliberate (one audit collection, REQ-WF-011) — trade-off: config entries
  lack ticket context, which is correct.
- **Sequence gaps on abort:** acceptable — monotonic display sequence, gaps
  harmless (documented).
- **`servingStartedAt` explicit vs log-derived:** explicit chosen (query
  simplicity, QUEUE_ENGINE §7 recommendation) — small redundancy, justified.
- **No `position`/`rank` field:** deliberate (DS-02); count query cost is the
  accepted trade-off, revisit only on profiling evidence.
- **Publish/rollback don't yet write ProcessLog:** gap vs API_DESIGN notes —
  recorded as UNQU-414 scope, not silently absorbed here.
- **Circular deps:** none — Ticket→Version is a one-way pin; Version never
  references Ticket.

---

## 14. Unresolved ambiguities (carried, none blocking)

A-02 (log atomicity → UNQU-411) · A-03 (customer auth → UNQU-701) ·
A-05 (org-suspension actor — platform ops, unrelated to queue model) ·
A-06 (skip policy → UNQU-408) · A-07 (stale SERVING sweeper — post-MVP) ·
A-10 (invite acceptance — member flows) · customerRef policy (UNQU-412/705).
