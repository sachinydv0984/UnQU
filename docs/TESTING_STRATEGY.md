# TESTING_STRATEGY.md — UnQU

> **Status (2026-12-06):** Tooling IMPLEMENTED — Vitest on both apps,
> Supertest integration tests, RTL component tests, and real-MongoDB model/
> service tests all exist and pass (74 server tests). DB tests run against
> **mongodb-memory-server single-node replica sets** (`tests/helpers/db.ts`)
> because UNQU-203 transactions require replica-set semantics — isolated,
> repeatable, no dependence on local mongod.

---

## 1. Test Pyramid & Stack

| Layer | Tool | Scope |
|---|---|---|
| Unit | Vitest | Pure logic: position calc, ETA math, state machine, validators, sequence formatting |
| API integration | Vitest + Supertest | Every endpoint: auth, authz, tenant scoping, validation, error paths |
| DB/persistence | Vitest + mongodb-memory-server (replSet) | Schema constraints, unique indexes, transactions, atomic sequence |
| Frontend | Vitest + React Testing Library | Components, forms, socket-driven UI states |
| E2E | Playwright | Full journeys: token→call→serve→complete; admin workflow build→publish |
| Concurrency | Vitest + Promise.all / worker threads | Parallel queue ops against real MongoDB semantics |
| Security | Supertest + manual audit | Auth bypass, tenant escape, injection, rate limits |

Environment: **mongodb-memory-server** — each DB-backed test file spins up a
single-node replica set (`MongoMemoryReplSet`, wiredTiger) via
`server/tests/helpers/db.ts` (`connectTestDb` / `clearTestDb` /
`disconnectTestDb`). Replica set is mandatory because UNQU-203 service
operations use transactions. The mongod binary is cached after first download.
Never run against dev/prod data. **DB-backed suites:** `user.model.test.ts`
(UNQU-202), `organization.model.test.ts`, `membership.model.test.ts`,
`organization.service.test.ts` (UNQU-203 — incl. transaction rollback,
last-admin invariants, and concurrent-operation tests), `auth.service.test.ts`,
`auth.routes.test.ts`, `rateLimit.test.ts` (UNQU-204 — register/login/JWT
attack cases/token invalidation/rate limits via Supertest against the same
replica set), `permissions.test.ts`, `tenantContext.test.ts`,
`tenantScope.test.ts` (UNQU-205 — RBAC matrix unit tests, tenant-context
integration incl. conflict/enum/suspension/live-membership cases, and
tenant-scoped read/update/delete/aggregation isolation tests),
`memberRoutes.test.ts` (UNQU-206 — member API tenant isolation: cross-tenant
member IDs → 404, list scoping, RBAC denial, invite idempotency, last-admin
invariants via API, membership ownership immutability, per-org uniqueness),
`authorize.test.ts`, `routeCoverage.test.ts`, `tenantLifecycle.test.ts`
(UNQU-207 — requirePermission middleware unit tests, exhaustive
role×permission matrix incl. wildcard/case denial, router-stack
route→permission coverage introspection, per-tenant role resolution,
role-change immediacy, hex-case conflict normalization, suspended-org
service guard, cross-tenant path manipulation),
`eventRoutes.test.ts` (UNQU-302 — event model constraints/immutability,
CRUD + lifecycle transitions, parent-resolved tenant isolation
(cross-tenant → uniform 404), RBAC denial, conflict hints, suspended org,
invited membership),
`workflowRoutes.test.ts` (UNQU-303 — atomic workflow+v1-version creation,
transaction rollback on version failure, A-13 partial-unique index verified
in MongoDB + concurrent activation (one 200/one 409, one ACTIVE), lifecycle
transitions + terminal archived state, cross-tenant 404s, RBAC, conflict
hints, suspended org).
CI runs lint → typecheck → unit → integration → build; E2E on main branches.

## 2. Mandatory Verification by Change Type

(Enforced by AGENTS.md §8 — summarized here with UnQU specifics.)

- **Queue state machine change** → unit tests for every transition edge + invalid-edge rejection.
- **Workflow/versioning change** → tests proving published immutability and ticket binding.
- **Auth/tenant change** → cross-tenant denial tests at API *and* socket level.
- **Any mutation endpoint** → integration test incl. validation failure + auth failure.
- **Socket events** → tests that events emit only post-commit to authorized rooms.

## 3. Critical Test Suites (detail)

### 3.1 Queue Concurrency (UNQU-905) — highest risk

- N parallel `call-next` on same counter → exactly N distinct tickets called (or fewer + QUEUE_EMPTY), never duplicates.
- Parallel `call-next` across counters serving same step → no ticket double-assigned.
- Parallel token issuance → unique sequences, no collisions.
- Duplicate `Idempotency-Key` submissions → single ticket/op.
- Repeat each ≥50 iterations or until stable; record flakiness policy.

### 3.2 Workflow Versioning (UNQU-906)

- Publish v2 while 100 tickets active on v1 → all continue on v1 steps.
- New tickets bind v2.
- Draft edits never affect published version (immutability test).
- Rollback (activate v1 again) affects only new tickets.
- Counter reassignment across versions doesn't strand tickets.

### 3.3 Tenant Isolation (UNQU-907)

- Org A user cannot read/modify Org B events, workflows, counters, tickets — API returns 403/404.
- Org A socket cannot join Org B rooms; receives no Org B events.
- Membership removal takes effect on next request/socket join.

### 3.4 State Machine (UNQU-405)

- Table-driven tests: every (from,to) pair valid/invalid per QUEUE_ENGINE.md §5.
- Terminal states reject all transitions.
- Every accepted transition produces exactly one ProcessLog with correct actor/timestamp.

### 3.5 Time Calculations (UNQU-801/802/704)

- Fixture tickets with known timestamps → assert waiting/processing/ETA values.
- Disabled steps excluded from ETA; multi-counter capacity reflected.

## 4. Frontend Testing Focus

- Queue dashboard renders server state; position updates on socket events.
- Workflow builder: add/remove/reorder steps produces correct payload.
- Operator console: call-next disabled when counter idle/no queue; error surfaces.
- Customer view: token lookup, position, ETA display.

## 5. E2E Scenarios (Playwright)

1. **Happy path:** admin builds workflow → publishes → creates counter → assigns operator → customer gets token → operator calls/completes through all steps → customer sees DONE.
2. **Versioning:** edit workflow mid-event → old tickets finish on v1, new tickets on v2.
3. **Isolation:** two orgs; verify no cross-visibility in UI.

## 6. Non-Functional Verification

- Performance baseline (UNQU-909): call-next p95 under simulated load; position-query cost at 10k tickets/step.
- Security (UNQU-908): auth fuzzing, JWT tampering, rate-limit checks, dependency audit (`npm audit`).
- Data integrity: kill server mid-operation → verify no half-applied transitions (once transactions decision made, QUEUE_ENGINE.md §9).

## 7. Coverage & Quality Gates (proposed)

- Statements/functions/lines ≥ 80% on `server/src/modules/queues` and `workflows` (critical paths); overall ≥ 70%.
- No merges with failing tests; flaky tests quarantined and fixed within a sprint.
- Coverage thresholds enforced in CI once tooling exists (UNQU-009/901).


## Tenant-isolation suite (UNQU-907)

`server/tests/tenantIsolation.test.ts` — consolidated cross-tenant matrix against real middleware/routes/services (no mocked authz). Two fully-seeded tenants per test (`makeTenant` fixture: org+admin+event+counter+workflow+PUBLISHED v1+DRAFT v2).

Coverage: cross-tenant reads (404 matrix across event/queue/tickets/counters/workflows/workflow/counter), cross-tenant writes (12 ops → 403/404, state+ProcessLog unchanged), parent-child mixing (foreign versionId→404, foreign counterId in step→publish 400), ownership-field overwrite (strict schema 400), ticket ops foreign→404, public lookupToken scope (own ticket only, event cross-check 404, no org internals, token≠staff auth), analytics services cross-tenant→404, malformed/nonexistent IDs.

Socket.IO isolation lives in `tests/realtime.test.ts` (room authz, cross-tenant silence, customer ticket-room binding). Operator-assignment isolation in `tests/counterAuthz.test.ts`. Query-convention isolation in `tests/tenantScope.test.ts`.

Run: `cd server && npx vitest run tests/tenantIsolation.test.ts`

Known limitation: customer-level history remains blocked (A-03 — no customer identity).
