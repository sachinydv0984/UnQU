# DEVELOPMENT_ROADMAP.md — UnQU

> **Status (2026-12-05):** Phases 0–1 **complete and verified**; UNQU-201
> (tenant strategy) **complete** — Phase 2 is next. Order follows
> MASTER_TASKS.md dependencies. No dates — sequencing by dependency readiness.

---

## Phase 0 — Repository Foundation ✅ COMPLETE

- [x] Documentation framework (UNQU-001/005/006/007/008).
- [x] **UNQU-009: Scaffold MERN app** — verified 2026-12-05.

## Phase 1 — Application Foundation ✅ COMPLETE

UNQU-101/102 architecture conventions → UNQU-103 env management →
UNQU-104 response envelope → UNQU-105 error handling → UNQU-106 validation →
UNQU-107 logging. All verified (16 tests green, builds clean).

*Exit criteria met:* runnable client+server, consistent API conventions, env
validation, global error handler, typecheck/test scripts green.
*(ESLint/CI still pending — tracked as UNQU-010.)*

## Phase 2 — Identity, Organization & Access — IN PROGRESS

~~UNQU-201 tenant strategy~~ **DONE 2026-12-05** (ADR-001 accepted; domain model,
schema, isolation rules, socket-room design documented) → **UNQU-202 user
model** ← *next* → UNQU-203 register/login → UNQU-204 JWT security →
UNQU-205 RBAC → UNQU-206 tenant isolation → UNQU-207 role permissions.

*Exit criteria:* admin/operator auth works; cross-tenant access denied (API level).

## Phase 3 — Dynamic Workflow Builder

UNQU-301 domain model → UNQU-302 events → UNQU-303 workflow CRUD →
UNQU-304–310 step operations (add/edit/remove/reorder/times/counters/enable) →
UNQU-311 validation → **UNQU-312 versioning** → **UNQU-313 active-ticket safety**.

*Exit criteria:* admin can build, validate, publish, and roll back workflows via API;
versioning guarantees proven by tests. **This is UnQU's core differentiator — do not ship queue engine without it.**

## Phase 4 — Queue Management Engine

UNQU-401 domain model → UNQU-402/403 token generation+sequencing →
UNQU-404 positioning → UNQU-405 state machine → UNQU-406–409 call/recall/skip/complete →
UNQU-410 workflow transitions → **UNQU-411 concurrency safety** → UNQU-412 idempotency →
UNQU-413 history → UNQU-414 process logs.

*Exit criteria:* full ticket lifecycle works end-to-end on backend with concurrency
tests green. MVP-technical-complete at this point (backend).

## Phase 5 — Counters & Operators

UNQU-501–507. *Exit:* operators see only their counters; counter ops permissioned.

## Phase 6 — Real-Time

UNQU-601–607. *Exit:* dashboards live-update; socket tenant isolation tested;
reconnect resync works.

## Phase 7 — Customer Experience (MVP completes here)

UNQU-701–706. *MVP release candidate:* admin builds workflow → customer gets token →
operator serves → customer watches live. QR (705) and deep analytics can slip.

## Phase 8 — Analytics

UNQU-801–806. Post-MVP; waiting-time/ETA accuracy improves with real data.

## Phase 9 — Quality & Security

UNQU-901–910 threaded throughout, gated hard before release: 905 concurrency,
906 versioning, 907 tenant isolation are **release blockers**.

## Phase 10 — Deployment

UNQU-1001–1007. *Exit:* production smoke tests pass; runbook documented.

---

## MVP vs. Post-MVP vs. Advanced

| Tier | Contents |
|---|---|
| **MVP** | Phases 0–7 core: scaffold → auth/RBAC/tenancy → workflow builder+versioning → queue engine → counters/operators → realtime → customer token dashboard. Single-region, one deployment. |
| **Post-MVP** | Analytics depth (802–806), QR tokens (705), reports, notifications (SMS/email), no-show sweepers, admin audit collection, workflow templates across events, ticket migration tool. |
| **Advanced** | SLA tracking, kiosk mode, integrations, forecasting, white-label, horizontal socket scaling, multi-region. |

## Milestone Gates

- **G1 (backend core):** end of Phase 4 — queue engine proven incl. concurrency tests.
- **G2 (MVP):** end of Phase 7 — usable product for one organization end-to-end.
- **G3 (production):** end of Phase 10 — monitored, documented, smoke-tested release.
