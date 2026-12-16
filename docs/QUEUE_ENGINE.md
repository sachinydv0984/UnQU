# QUEUE_ENGINE.md — UnQU

> **PROPOSED design — nothing implemented.** This is the core technical document for
> the queue engine. Sections marked "Current" reflect the audited (empty) repository;
> everything else is the intended design to be validated during Phases 3–4
> (UNQU-301–414) and refined as implementation lands.

---

## 1. Responsibilities & Boundaries

- **Workflow layer** decides *what* a customer journey is: ordered steps, names,
  estimated durations, counter eligibility, enable/disable — expressed as immutable
  WorkflowVersions.
- **Queue engine** decides *how* customers move: token issuance, FIFO ordering,
  state transitions, counter assignment, logging, real-time broadcast.
- The engine **never hardcodes** step names or workflow shapes (AGENTS.md §6.3).
- Backend is authoritative; clients render state only (AGENTS.md §6.1).

## 2. Domain Objects (engine view)

| Object | Engine-relevant fields |
|---|---|
| Ticket | token, eventId, workflowVersionId, currentStepKey, status, stepEnteredAt, sequence, customerRef |
| WorkflowVersion (snapshot) | ordered steps[]: {key,name,position,estimatedDurationSec,enabled,counterIds[]} |
| Counter | id, eventId, served step keys, status |
| ProcessLog | every transition: actor, action, from→to, timestamp |

Step identity within a version: a stable `key` (slug/uuid) — names are display-only
and editable in drafts; published versions are immutable so keys are safe references.

## 3. Token Generation (REQ-QM-001/002)

- Format: `<EVENT_PREFIX>-<SEQ>` e.g. `TKT-1`; **IMPLEMENTED (UNQU-402/403)** —
  prefix = `event.tokenPrefix` at issuance time; sequence per event via
  `sequences` doc `_id="event:<eventId>:token"`, atomic `$inc` inside the issue
  transaction (`services/ticket.service.ts`).
- Uniqueness scope: **per event, unconditionally** — unique index
  `(eventId, token)`; sequence is monotonic and never reused (A-11), so no
  legitimate token repeat can occur (implemented unconditional — MongoDB
  partialFilterExpression cannot express the originally sketched `$nin`).
- **Transaction semantics (verified UNQU-403):** sequence `$inc`, Ticket insert,
  and first ProcessLog entry commit or abort together — an aborted issuance
  leaves NO sequence residue (counter rolls back; retry reuses the number).
  Verified by forced-failure tests at both Ticket.create and ProcessLog.create.
  Caveat: this guarantee holds only inside the transaction — it does NOT cover
  a commit-then-lost-response retry (HTTP idempotency = UNQU-412).
- **Event independence (verified):** counters are per-event documents; identical
  numeric suffixes across events are legal — uniqueness is `(eventId, token)`.
- **Prefix mutability (verified):** `tokenPrefix` is PATCH-able; existing Ticket
  tokens are immutable (old prefix retained), new issuances use the new prefix,
  sequence continues unaffected. No rewrite of historical tokens.
- Issuance is idempotent (**IMPLEMENTED UNQU-412**): body `idempotencyKey` +
  partial unique index `(eventId, idempotencyKey)` — same key+customerRef
  replays the original ticket (sequence NOT re-incremented); different payload
  → `409 IDEMPOTENCY_CONFLICT`; concurrent same-key → exactly 1 ticket.
- Transition ops idempotent (**UNQU-412**): `Idempotency-Key` header on
  call-next/serve/recall/complete → `IdempotencyRecord` claimed + business
  effect + stored response in ONE txn; unique `(org,operation,scopeId,key)`;
  replay returns stored response; key reuse w/ different payload →
  `409 IDEMPOTENCY_CONFLICT`; absent key → normal execution.
- One active ticket per customer-contact per event (configurable) prevents abuse —
  policy flag deferred.

## 4. Queue Positioning & FIFO (REQ-QM-003)

- Position of a ticket at step S = rank among tickets in the same event, same
  `currentStepKey=S`, `status=WAITING`, ordered by `(stepEnteredAt, sequence)`.
- **IMPLEMENTED (UNQU-404):** `GET /events/:eventId/queue` returns
  `{queue:[{stepKey, waiting:[{id,token,sequence,position,stepEnteredAt,
  issuedAt,customerRef}]}]}` — one indexed find (projection, sorted) + O(n)
  rank assignment in `services/queue.service.ts`. `$setWindowFields` rejected:
  `$documentNumber` requires single-field sortBy, can't express the compound
  FIFO key. Non-WAITING tickets are excluded entirely (contract = "aggregated
  WAITING lists per step"; per-ticket position endpoint not in API_DESIGN).
- **Design choice:** position computed, never stored (DS-02) — no `position`
  field, no QueueEntry; skip/recall/insert cannot drift. Revisit only on
  profiling evidence (maintained rank = careful invalidation).
- FIFO ordering key: `stepEnteredAt` then `sequence` (deterministic tie-break).
- Index note: query filters `{eventId, organizationId, status:'WAITING'}` sorts
  `(currentStepKey, stepEnteredAt, sequence)`; existing
  `(eventId,currentStepKey,status,stepEnteredAt,sequence)` covers the eventId
  prefix — in-memory sort acceptable at MVP volumes; a dedicated
  `(eventId,status,currentStepKey,stepEnteredAt,sequence)` index is the
  documented upgrade path if profiling demands.

## 5. Ticket Lifecycle / State Machine (REQ-QM-006)

```mermaid
stateDiagram-v2
    [*] --> WAITING : issue (first enabled step)
    WAITING --> CALLED : call-next / recall re-arm
    CALLED --> SERVING : operator starts service
    CALLED --> WAITING : recall / no-show timeout
    SERVING --> WAITING : complete → advance to next enabled step
    SERVING --> DONE : complete at final step
    WAITING --> SKIPPED : skip (per rules)
    CALLED --> SKIPPED : skip
    SKIPPED --> WAITING : reinstate (optional, admin)
    WAITING --> CANCELLED : cancel
    CALLED --> CANCELLED : cancel
    SERVING --> CANCELLED : cancel (admin override)
    DONE --> [*]
    CANCELLED --> [*]
```

Rules:
- **IMPLEMENTED (UNQU-405):** `transitionTicket(tenant, ticketId, to, opts)` in
  `services/queue.service.ts` — service-layer engine; per-op HTTP endpoints
  land with UNQU-406–409. Guarantees:
  - Edge validation against the diagram → `409 INVALID_TRANSITION`; terminal
    states (DONE, CANCELLED) sealed.
  - Conditional `findOneAndUpdate` guarded on expected `status` inside a
    MongoDB transaction together with the ProcessLog insert — concurrent
    losers either 409 or transaction-retry into a legitimately-chained valid
    edge (serializable outcome, never an overwrite).
  - Field rules: →WAITING resets `stepEnteredAt` (+optional `stepKey` validated
    against the pinned version's enabled steps → `409 INVALID_STEP`); →SERVING
    sets `servingStartedAt`; →DONE sets `completedAt`; others status-only.
  - Tenant-scoped lookup → uniform `404 TICKET_NOT_FOUND`; malformed id → 404.
  - ProcessLog per transition (`ticket.<state>` action, from/to status, pinned
    workflowVersionId + resolved workflowId, actor) — atomic with the update
    per the issue/publish transaction pattern; **A-02 final
    concurrency-stress verification remains UNQU-411**.
- SKIPPED semantics: skipped tickets leave the queue for that step — they do not
  silently rejoin; whether skip advances the ticket or removes it is a per-event
  policy flag (open detail for UNQU-408).

## 6. Workflow Execution (REQ-QM-004/010)

- On issuance: resolve event's **active published workflow version**; ticket stores
  `workflowVersionId` — immutable thereafter.
- `currentStepKey` starts at first `enabled` step in version order.
- On service completion: find next `enabled` step after current in version order;
  set `currentStepKey`, `status=WAITING`, `stepEnteredAt=now`; write log.
- Disabled steps are transparent: engine skips them when advancing; tickets never
  rest on a disabled step (except tickets already mid-step when a *draft* disables
  it — published versions are immutable, so this only arises via explicit migration,
  UNQU-313).
- Step removal mid-flight cannot happen for published versions (immutability) —
  changes require a new version; migration policy governs existing tickets.

## 7. Counter Assignment & Call-Next (REQ-QM-005/008, REQ-CO)

- Counter serves a set of step keys (assigned from a workflow version's steps).
- `call-next(counterId)` — **IMPLEMENTED (UNQU-406)**: `POST /counters/:counterId/call-next`
  (`queue:operate` **+ UNQU-507 assignment check**: OPERATOR needs active OperatorAssignment to the route counter — call-next; ticket ops resolve counter from latest `ticket.called` ProcessLog — ORG_ADMIN bypass; 403 `COUNTER_NOT_ASSIGNED`):
  1. Counter resolved tenant-scoped → `404 COUNTER_NOT_FOUND`; `disabled` →
     `409 COUNTER_DISABLED`; empty `stepKeys` → `409 QUEUE_EMPTY`.
  2. Select candidate: oldest `WAITING` ticket in counter's event whose
     `currentStepKey` ∈ counter.stepKeys AND whose pinned version step is
     enabled AND lists this counter in `counterIds` — **both sides must agree**
     (**VERIFIED UNQU-503**: full truth table, cross-event isolation,
     disabled-mid-flight progression, v1-pin-vs-v2-publish eligibility —
     `tests/counterAssignmentRuntime.test.ts`)
     (REQ-WF-006 step declares serving counters; BR-CO-04 counter serves only
     its stepKeys). Order `(stepEnteredAt, sequence)`. No eligible → `409 QUEUE_EMPTY`.
  3. **Atomic claim** (§9/BR-Q-04): candidate scan + `transitionTicket→CALLED`
     (conditional `{status:'WAITING'}` update) + ProcessLog inside ONE MongoDB
     transaction — `transitionTicket` accepts an optional caller session.
     Concurrent loser hits write conflict → txn retry re-scans → claims the
     NEXT candidate (bounded by driver retry policy).
  4. Response `{ticket (CALLED), counter}`; socket emits post-commit = UNQU-604.
- Serve: `CALLED→SERVING` + `servingStartedAt` — **IMPLEMENTED (UNQU-410)**
  `POST /tickets/:ticketId/serve` (`queue:operate` + UNQU-507 assignment vs calling counter); `expectedFrom:'CALLED'`.
  Disabled-step runtime handling verified end-to-end (UNQU-410): issuance lands
  on first ENABLED step; completion skips disabled by `position`; published
  versions immutable so a bound version's flags never change mid-flight.
- Recall: `CALLED→WAITING` + log — **IMPLEMENTED (UNQU-407)** `POST /tickets/:ticketId/recall`
  (`queue:operate` + UNQU-507 assignment, ticketTenant→uniform 404). `recallTicket()` wraps
  `transitionTicket` with `expectedFrom:'CALLED'` — evaluated inside the txn
  so SERVING/SKIPPED/DONE/etc. are rejected atomically (matrix allows
  SERVING→WAITING as the UNQU-409 advance edge; recall must not hijack it).
  Recalled tickets re-enter at BACK of queue (`stepEnteredAt` resets);
  front-of-queue recall policy = open product detail (A-19).
- Skip: `WAITING|CALLED→SKIPPED` + log + position recalculation is implicit (computed).
- Complete: `SERVING→(next step WAITING | DONE)` + timestamps + log —
  **IMPLEMENTED (UNQU-409)** `POST /tickets/:ticketId/complete` (`queue:operate` + UNQU-507 assignment,
  ticketTenant). `completeTicket()`: one txn — SERVING check → pinned version →
  next enabled step by `position` (disabled skipped, gaps ok, array order
  irrelevant) → `transitionTicket→WAITING(stepKey)` or `→DONE` on shared
  session. Missing current step in pinned version → `409 CURRENT_STEP_NOT_FOUND`
  (data-integrity, never silent DONE). Log metadata `{complete,fromStep,toStep}`.
  - `actualProcessingSec = completedAt − servingStartedAt` (store `servingStartedAt`
    when CALLED→SERVING; if SERVING state is implicit, derive from log — decide in
    UNQU-405/409; recommend explicit field for query simplicity).

## 8. Waiting & Processing Time Math (REQ-QM-010/011)

- `waitingSec(step)` = `now − stepEnteredAt` for current step.
- `actualProcessingSec` = completion − service start (per step, summed for ticket).
- `estimatedWaitSec` = Σ over steps ahead of ticket: `estimatedDurationSec ×
  ceil(remainingDemand / servingCapacity)` — capacity = number of active counters
  serving that step. Simplified MVP: `estimatedDurationSec(step) × position/avgBatch`;
  refine in UNQU-704/801 with real data. Always computed server-side.

## 9. Concurrency & Consistency (REQ-QM-008/009 — critical)

Requirement: two simultaneous `call-next` on the same/different counters must never
assign the same ticket.

**Chosen approach (proposed, simplest correct):**

1. **Atomic conditional updates** — MongoDB `findOneAndUpdate` with filter
   `{ _id, status: "WAITING" }` and update `{ $set: { status: "CALLED", ... } }`.
   Exactly one concurrent caller wins; the loser re-queries for the next candidate.
   No distributed lock needed for single-doc transitions.
2. **Atomic sequence generation** — `sequences` collection `$inc` for tokens.
3. **Unique indexes** — token uniqueness, (eventId, sequence).
4. **Idempotency keys** — client retry of call-next/issue returns prior result.
5. **Multi-document atomicity** — ticket update + processlog insert ideally atomic.
   Options: MongoDB transaction (replica set required) OR embed last-transition
   summary on ticket + tolerate log-write retry. **Decision deferred to UNQU-411**;
   default plan: single-doc conditional update first, transaction for
   issue-ticket+first-log if tests show a gap. Document final choice + limits here.
6. **Optimistic concurrency** — optional `version`/`__v` guard on ticket updates
   for admin edits; queue transitions rely on status-guard instead.
7. **Failure recovery** — crashed operator mid-SERVING: ticket stays SERVING until
   recall/timeout policy (configurable `noShowTimeoutSec`) returns it to WAITING;
   sweeper job (proposed, post-MVP) handles stale states. Logged as SYSTEM actor.

Explicitly **not** planned initially: Redis locks, Kafka, microservices — no
demonstrated need (AGENTS.md §4).

**VERIFIED (UNQU-411, 2026-12-08):** all queue write paths — issue, call-next,
serve, recall, complete/advance — perform the Ticket mutation AND its ProcessLog
insert inside ONE MongoDB transaction (`session.withTransaction`) on the replica
set, with conditional `{status: expected}` updates. Stress evidence
(`tests/queueConcurrency.test.ts`, 8 scenarios): 10-way cross-counter call-next
→ exactly N distinct claims; serve/recall/complete races → one winner, valid
final state, single log; DONE terminal under op storm; publish-vs-complete keeps
v1 pin; write-failure injection → zero residue + clean retry. **Limits:**
verified on single-node replica set (mongodb-memory-server); multi-node/
sharded deployments untested; crash-mid-commit relies on standard MongoDB txn
durability; HTTP-level idempotent retry now covered by UNQU-412.

## 10. Workflow Versioning Interaction (REQ-WF-007/008/009)

- Publish creates immutable version snapshot; `workflows.activeVersionId` flips.
- New tickets bind to the new active version.
- Existing tickets keep `workflowVersionId` → their step order/timings/counter
  eligibility remain exactly as issued. **Engine resolves steps from the ticket's
  bound version, never from "current" workflow.**
- Counter step eligibility: counters assigned per version — when a new version
  publishes, admin re-assigns counters; until then call-next for unmapped steps
  finds no eligible counter (surfaced as queue stall metric, not silent failure).
- Migration of active tickets to a new version: **not automatic**; explicit admin
  migration tool is post-MVP. Default policy: tickets finish on their version.

## 11. Real-Time Broadcast (REQ-RT-*)

- After committed transition: emit to rooms `event:<id>` (queue/counter updates),
  `counter:<id>` (called ticket), `ticket:<id>`/customer scope (position/status).
- Payloads carry enough state for clients to resync without refetch; reconnect →
  client fetches snapshot (`GET /events/:id/queue`, `GET /tickets/:id`).
- No broadcast before DB commit — clients must never see phantom state.

## 12. Failure Modes & Edge Cases

| Case | Handling |
|---|---|
| Empty queue on call-next | Return `QUEUE_EMPTY`; no state change |
| Counter serves step with no WAITING tickets | `QUEUE_EMPTY` |
| All steps disabled in draft | Publish validation rejects (REQ-WF-010) |
| Ticket's step removed in *new* version | Irrelevant — ticket uses bound version |
| Operator reassigned mid-service | Active ticket completes; new calls respect new assignment |
| Duplicate issue request | Idempotency-Key → same ticket returned |
| Server crash mid-transition | Single-doc atomic update ⇒ either fully applied or not; log written in same txn if adopted |

## 13. Test Matrix (maps to MASTER_TASKS.md)

| Area | Tests | Tasks |
|---|---|---|
| Token issuance | unique, formatted, idempotent, concurrent | UNQU-402/403/412 |
| Position/FIFO | ordering, tie-breaks, skip effects | UNQU-404 |
| Transitions | every valid/invalid edge | UNQU-405 |
| Call-next | assignment, permissions, empty queue | UNQU-406/507 |
| Recall/skip/complete | state correctness + logs | UNQU-407–409 |
| Version binding | ticket unaffected by new publish | UNQU-312/313/906 |
| Concurrency | N parallel call-next → distinct tickets; repeated runs | UNQU-411/905 |
| Multi-step journey | issue→…→DONE across configured steps | UNQU-410/904 |
