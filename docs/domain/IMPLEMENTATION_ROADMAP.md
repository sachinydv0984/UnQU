# IMPLEMENTATION_ROADMAP.md — UNQU-301

Maps the approved design onto the existing MASTER_TASKS.md task IDs. No new
task IDs invented; proposed additions marked **[PROPOSED-ID]** pending
project-owner approval. Phase-2 tasks (UNQU-201–207) are complete and are
dependencies, not work items here.

## Sequence (dependency-ordered)

| Order | Task ID | Objective | Deps | Design dependencies | Readiness |
|---|---|---|---|---|---|
| 1 | **UNQU-301** (this) | Domain model design | UNQU-201 | — | DONE pending approval |
| 2 | UNQU-302 | Event management API + tenant scoping | UNQU-201, 301 | events schema (DATABASE_DESIGN); BR-EVT-01..03 | READY after approval |
| 3 | UNQU-301→303 chain | Workflow domain model detail → Workflow/WorkflowVersion impl | UNQU-301 | **A-01 steps-embedding, A-13 one-active-workflow** must be confirmed | CONDITIONALLY READY (A-01/A-13) |
| 4 | UNQU-304–311 | Steps CRUD, reorder, edit, remove, enable/disable, counter assignment on steps, validation | UNQU-303 | BR-WF-02 publish validation | BLOCKED on UNQU-303 |
| 5 | UNQU-312–314 | Versioning/publish/rollback + migration policy | UNQU-311 | DS-10 txn pattern; A-02 partially | BLOCKED on UNQU-311 |
| 6 | UNQU-401–403 | Ticket model + token issuance + sequences | UNQU-302, 312 | BR-Q-01/02; idempotency design | BLOCKED |
| 7 | UNQU-404–405 | Position/FIFO + state machine | UNQU-403 | BR-Q-03/05; DS-02 | BLOCKED |
| 8 | UNQU-406–409 | call-next/recall/skip/complete | UNQU-405, 501–503 | BR-Q-04/08/10 | BLOCKED (needs counters) |
| 9 | UNQU-410–414 | Multi-step journey, version binding, concurrency, idempotency, history/logs | UNQU-406–409 | A-02 decision at UNQU-411 | BLOCKED |
| 10 | UNQU-501–507 | Counters + operator assignments | UNQU-302, 303 | BR-CO-01..04; REQ-CO-005 object authz | BLOCKED on events; parallel-ok with queue engine design |
| 11 | UNQU-601–607 | Socket auth/rooms/broadcasts/resync | UNQU-414, 507 | ADR-007 socket portion | BLOCKED |
| 12 | UNQU-701–706 | Customer token UX + tracking + history | UNQU-403, 412 | **A-03 customer auth model** confirm | CONDITIONALLY READY (A-03) |
| 13 | UNQU-801–806 | Analytics over ProcessLog/Ticket | UNQU-414 | BR-X-05 aggregation scoping | BLOCKED |
| 14 | UNQU-901–910 | E2E, security audit, perf, deployment | all above | — | BLOCKED |

## Critical-path note

The queue engine (UNQU-401+) needs BOTH events (302) and at least draft
workflows/counters to be meaningful — but ticket issuance only requires an
active published workflow version, so counters (Phase 5) are NOT a blocker
for issuing/positioning tickets; they block call-next only. Recommended
order: 302 → 303/311/312 (thin vertical: event→workflow→publish) → 401–405
(ticket core) → 501–503 (counters) → 406–414 (operations) → realtime/customer.

## Blocked decisions (must resolve before dependent tasks)

| Decision | Blocks | Owner |
|---|---|---|
| A-01 steps embedding (ADR-003 accept?) | UNQU-303 schema | architecture review |
| A-13 one-active-workflow-per-event | UNQU-303/312 | product |
| A-05 who suspends/manages orgs (no platform actor) | org lifecycle ops | product |
| A-03 customer auth model (ADR-005 accept?) | UNQU-701+ | product |
| A-06 skip semantics | UNQU-408 | product |
| A-02 ticket+log atomicity | UNQU-411 | engineering (test-driven) |
| A-10 invite-acceptance flow | member onboarding UX | product |

## Test requirements per layer (inherited from TESTING_STRATEGY.md)

- Models: schema/persistence tests on replSet (precedent UNQU-202/203).
- Services: transactional + invariant tests (last-admin precedent).
- Routes: Supertest integration incl. cross-tenant denial per module.
- Queue ops: state-transition AND concurrency tests mandatory (AGENTS §8,
  QUEUE_ENGINE §13 matrix).
- Route coverage: `routeCoverage.test.ts` introspection must be extended as
  new routers register (it will fail loudly if a route lacks the chain —
  keep it updated).

## Documentation per task

Each implementation task updates: API_DOCUMENTATION (endpoint contracts),
DATABASE_SCHEMA (collection finalized), DOMAIN_MODEL (status flips
PROPOSED→IMPLEMENTED), BUSINESS_RULES (rules verified), TESTING_STRATEGY,
MASTER_TASKS, CURRENT_STATE. ADRs only for deviations from this design.
