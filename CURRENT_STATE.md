# CURRENT_STATE.md — UnQU Verified Implementation Truth

> This file describes **what actually exists and has been verified** in the repository.
> It is the single source of implementation truth for all AI agents.
> Update it at the end of every session. Never record unverified claims as fact.

---

## 1. Project Metadata

| Field | Value |
|---|---|
| Project name | UnQU |
| Category | Configurable, event-based queue management platform |
| Development phase | **Feature-complete + production-gated — release gate PASSED (READY WITH EXPLICITLY ACCEPTED RISKS); next: Phase 10 deployment UNQU-1001–1007** |
| Repository audit date | 2026-12-05 (greenfield confirmed); scaffolded same day |
| Git repository | Initialized 2026-12-05; **first commit `dbf16b1` created 2026-12-16** (236 files baseline) |
| Latest commit | `dbf16b1` — "Initial commit: UnQU queue management platform baseline" (2026-12-16) |
| Last updated | 2026-12-17 |

### History

- 2026-12-17 (session 25): **Registration & onboarding UI implemented +
  verified.** New public `/register` page (`client/src/pages/RegisterPage.tsx`):
  name/email/password + optional organization creation (name+slug, client
  validation mirrors backend contract — advisory only; backend Zod schema,
  rate limits, and transactional org bootstrap unchanged and authoritative).
  Flow: `POST /auth/register` via new `register()` in `lib/staff.ts` (typed
  `RegisterInput`/`RegisterResult`), then the normal `AuthContext.login()`
  path so `/auth/me` loads real memberships — `login()` now returns
  `MembershipInfo[]` (additive signature change; LoginPage unaffected).
  Post-register destination derived from actual memberships: active
  ORG_ADMIN → `/admin`, otherwise `/operator` (which already renders an
  explicit no-membership/invite state — no fabricated permissions). Auto-login
  failure after successful registration shows an "Account created" panel
  linking to `/login`. Error mapping: EMAIL_TAKEN, ORGANIZATION_SLUG_TAKEN,
  VALIDATION_ERROR, RATE_LIMITED → friendly messages; network/unknown →
  generic. Entry points: "Create an Account" card on HomePage, "Create an
  account" link on LoginPage. No backend changes; no new dependencies.
  Independent review fixes: (a) submit guard uses a ref (state read was not
  synchronous — same-tick double submits could both pass); (b) REAL defect
  found by new E2E — post-register `navigate()` raced the phase-driven
  `<Navigate to="/">` and lost, landing users on HomePage; fixed via
  `registeredRef` suppressing the generic redirect once register succeeds.
  New `client/e2e/register-journey.spec.ts` (6 tests, real browser + API:
  standalone→/operator, org→/admin, dup email/slug, short password,
  double-submit→single account, auto-login JWT). `e2e/global-setup.ts`
  now sets high RATE_LIMIT_* env on the isolated test backend (suite does
  >10 logins from one IP; production defaults unchanged).
  Verified: client **55/55 (9 files)** incl. 13 new RegisterPage tests,
  client typecheck+build clean, Playwright **20/20** (14 existing + 6 new),
  root build PASS. **Manual browser verification: all nine scenarios PASS**
  (owner-executed 2026-12-17 against the running app): (1) standalone
  register → operator console, (2) register+org → admin console with
  ORG_ADMIN membership, (3) duplicate email rejected, (4) duplicate org
  slug rejected, (5) invalid password rejected, (6) rapid double-submit →
  single account, (7) automatic login (JWT session, no re-login),
  (8) org creator reaches Admin Console, (9) standalone user reaches
  Operator console. Automated E2E (`register-journey.spec.ts`) independently
  covers the same nine scenarios — real browser + backend + MongoDB.
- 2026-12-16 (session 24): **Independent audit + UNQU-912 + repo protection.**
  Full evidence-driven audit (`UNQU_PROJECT_ANALYSIS_REPORT.md`,
  `NEXT_DEVELOPMENT_TASK.md`): all six BUG-001…006 defects from the 2026-12-14
  audit verified FIXED in source (DEFECT_REGISTER statuses were stale — now
  corrected). **UNQU-912 implemented:** customer surfaces now enforce
  `Organization.status` — `lookupTicket` returns uniform 404 on suspended org;
  customer socket handshake (`lookupToken` + legacy `ticketId`) rejects via
  `orgIsActive`, subscribe re-checks live status; new regression test in
  `publicTickets.test.ts`. **Flaky test fixed:** `tests/helpers/db.ts` awaits
  `Model.init()` index builds (root cause of intermittent duplicate-slug 11000
  race). **Bookkeeping:** UNQU-002/003/004/504/901/902 → COMPLETED_VERIFIED;
  UNQU-010 → IN_PROGRESS (only ESLint/Prettier remains — registry installs
  impractical offline; `MONGOMS_DISABLE_POSTINSTALL` documented). **Git:**
  baseline commit `dbf16b1` (236 files; `.env`/secrets excluded — verified).
  **DX:** root `setup` now uses `npm ci`; `docs/LOCAL_DEVELOPMENT.md` created.
  Verified: server typecheck clean; targeted suites 31/31; live dev boot —
  backend :4000 health 200 (db disconnected — `server/.env` points at Atlas
  `unqu-cluster` which is unreachable from this network; readiness correctly
  503), override run on :4101 with local rs0 → health+ready 200 db:connected,
  register smoke PASS, bad-credential socket rejected. Full regression suite
  results recorded in §8.
- 2026-12-05 (earlier): workspace was completely empty; documentation framework created.
- 2026-12-05 (session 2): user approved **ADR-001 Option B** and **ADR-002 Option A**.
  UNQU-009 scaffolded; Phase 1 tasks UNQU-101 through UNQU-107 implemented and verified.
- 2026-12-05 (session 3): **UNQU-201 completed** — organization/tenant architecture
  defined across DOMAIN_MODEL, DATABASE_SCHEMA, SYSTEM_ARCHITECTURE,
  SECURITY_GUIDELINES, DEVELOPMENT_ROADMAP; ADR-007 added (PROPOSED). Doc-only
  task; no application code changed. Prior implementation re-verified: 14 server
  + 2 client tests pass, typecheck clean.
- 2026-12-06 (session 4): **UNQU-202 completed** — global User model + scrypt
  password helpers + real-MongoDB test suite (22 new tests; 36/36 server tests
  green). Organization/Membership model ownership gap identified → assigned to
  UNQU-203 scope note in MASTER_TASKS.md.
- 2026-12-06 (session 5): **UNQU-203 completed** — Organization + Membership
  models and transactional bootstrap/admin service (74/74 server tests).
  Phase 2 task IDs renumbered per user directive (see MASTER_TASKS Dependency
  Notes). ADR-008 ACCEPTED: MongoDB transactions required → replica-set
  deployment mandatory; tests migrated to mongodb-memory-server replSet.
- 2026-12-07 (session 6): **UNQU-204 completed** — register/login/JWT auth
  (110/110 server tests). `jsonwebtoken` + `express-rate-limit` added; ADR-009
  ACCEPTED (Bearer JWT, `authVersion` invalidation, in-memory rate limits).
- 2026-12-07 (session 7): **UNQU-205 completed** — RBAC permission map +
  tenant-context middleware + `requirePermission` + `tenantOrgFilter`
  convention + minimal org endpoints (135/135 server tests). ADR-007 REST
  portion implemented.
- 2026-12-07 (session 8): **UNQU-206 completed** — member-management API on
  the org-owned `memberships` collection with full tenant isolation
  (153/153 server tests). `memberships.userId`/`organizationId` now
  schema-immutable. ADR-010 ACCEPTED.
- 2026-12-07 (session 9): **UNQU-207 completed + Phase 2 closed** — full
  authorization audit/verification: exhaustive permission matrix, route-
  coverage introspection test, per-tenant role tests, service trust-boundary
  audit (169/169 server tests). Minor hardening: hex-case conflict
  normalization, suspended-org update guard.
- 2026-12-07 (session 10): **UNQU-301 completed (design-only)** — complete
  logical domain model in `docs/domain/` (11 docs): entity catalog,
  relationships, lifecycles, 30 business rules, DB/API design, roadmap,
  traceability, ambiguity register (15 items), validation matrix. No code
  changed. Awaiting owner approval before UNQU-302/303 implementation.
- 2026-12-08 (session 11): **UNQU-302 completed** — events module:
  org-owned Event model + CRUD/lifecycle API, parent-resource tenant
  resolution (`createParentTenantContext`), full tenant isolation + RBAC
  (183/183 server tests). BR-EVT-02 ticket-archive guard deferred to
  UNQU-401+. Design treated as approved via task issuance.
- 2026-12-08 (session 12): **UNQU-303 completed** — workflow configuration:
  Workflow + WorkflowVersion models (A-01 embedded steps, A-13 partial
  unique active-workflow index verified in MongoDB), transactional
  create with initial DRAFT v1, lifecycle transitions, full isolation/RBAC
  (201/201 server tests). MongoDB converted to replica set `rs0` (Stage
  5/6 verified: transactions work, dev+test infra ready). ADR-003
  ACCEPTED; A-01/A-13 CONFIRMED. `docs/domain/WORKFLOW_LIFECYCLES.md`
  restored from evidence-based reconstruction (original unrecoverable —
  no git history); provenance-tagged.
- 2026-12-10 (session 13): **Client verification gates restored + realtime
  defect fixed.** Root-caused two failures: (a) `client/vite.config.ts`
  `process.env` untyped — `tsconfig.node.json` now has `"types": ["node"]`
  and `@types/node@^22.10.5` added as client devDependency (typecheck +
  `vite build` were failing); (b) E2E `call-next` assertion expected a
  nonexistent response shape — corrected to the real contract
  `data.ticket.id`. The corrected assertion then exposed a **real backend
  defect**: `emitTicketUpdate` callers in `counter.controller.ts` (call-next,
  both paths), `ticket.controller.ts` (staff issue) and
  `publicTicket.controller.ts` (public issue) omitted `updatedAt`, so
  `ticket:updated.stateChangedAt` was `null` — clients' UNQU-607 ordering
  rule discarded the event as stale and live status never updated.
  Fixed by passing `updatedAt` at all four call sites; regression assertion
  added in `tests/realtime.test.ts`. Verified: client typecheck/build PASS,
  client 16/16, Playwright **6/6**, server 434/434, server typecheck+build
  PASS, root `npm run build` PASS.
- 2026-12-10 (session 14): **UNQU-711 Operator Console implemented +
  verified.** First staff UI: `/login`, `AuthContext`+`ProtectedRoute`,
  `/operator` (assigned counters, org discovery, invite accept),
  `/operator/counters/:id` workspace (queue snapshot, current ticket,
  call-next/serve/recall/complete, live counter+event socket rooms,
  reconnect resync). Three minimal backend contract completions were
  required and tested: `/auth/me` +memberships (org discovery),
  `POST /organizations/:orgId/members/accept` (invited→active — no
  activation path existed), `GET /counters/:counterId/current`
  (counter-claimed in-flight ticket). Token storage: sessionStorage
  (ADR-011). Verified: server **437/437** (47 files), client **32/32**
  (7 files), Playwright **10/10** (operator-journey.spec.ts added),
  typecheck+build clean both, root build PASS. UNQU-903/904 closed.
- 2026-12-10 (session 15): **UNQU-712 Organization Admin Console
  implemented + verified.** `/admin` routes (org overview, events CRUD +
  lifecycle, workflows + version history + DRAFT step editor + publish/
  activate, counters + stepKeys + operator assignments, members
  invite/role/remove) behind `AdminRoute` (active ORG_ADMIN required).
  Two minimal backend contract completions: `GET /workflows/:id` now
  returns documented `{workflow, versions[]}`; `GET
  /counters/:id/assignments` (assignment:manage). Verified: server
  **439/439** (48 files), client **38/38** (8 files), Playwright
  **14/14** (admin-journey.spec.ts added), typecheck+build clean both,
  root build PASS.
- 2026-12-10 (session 16): **UNQU-313 workflow-change ticket survival
  verified** (test-only; no production defect found). Migration rule =
  immutable `workflowVersionId` pin ("pin never changes"; no migration
  mechanism documented or needed). New
  `tests/activeTicketSurvival.test.ts`: 100 real-issued tickets survive
  v1→v2 publish+activate field-by-field; new issuance pins v2; pinned
  ticket progresses on v1 steps (a→b, not v2's c); rollback re-points
  without migrating tickets. UNQU-906 + UNQU-905 closed on existing
  evidence. Verified: server **441/441** (49 files); typecheck+build+
  root build clean.
- 2026-12-10 (session 17): **UNQU-911 index deployment utility**
  implemented + verified. `server/src/lib/indexDeploy.ts` +
  `src/scripts/deploy-indexes.ts` (`npm run db:indexes -- --check|--apply`):
  inventories all 24 declared indexes from Mongoose models, preflight
  read-only, apply creates only missing + post-verifies, conflicts and
  duplicate-key unique failures reported without destructive action,
  idempotent. Ops doc `docs/DATABASE_OPERATIONS.md`. Verified:
  indexDeploy.test.ts 6/6 (real replSet catalog), CLI vs dev DB
  (24/24 equivalent, exit codes correct), server **447/447** (50 files);
  typecheck+build+root build clean.
- 2026-12-10 (session 18): **UNQU-911 hardened to v2 spec** — added
  UNEXPECTED classification, collation comparison, sparse+PFE-aware
  duplicate preflight with per-index refusal (`duplicateBlocks`),
  concurrent-createIndex catalog re-read, `--check` exits 1 on
  missing/conflict (deployment-gate safe). CLI verified end-to-end on
  isolated real DB (24 missing→apply→24 equivalent→idempotent). Tests now
  **448/448** (50 files); typecheck+build+root build clean.
- 2026-12-10 (session 19): **UNQU-908 security audit** completed.
  `docs/SECURITY_AUDIT.md` created — architecture map, threat model,
  SEC-1..8 revalidation (SEC-1 lookupToken plaintext + SEC-3 legacy
  ticketId socket credential remain open accepted risks; SEC-4/5
  documented decisions), dependency audit (server 14 / client-prod 5 —
  mostly dev-only or breaking upgrades deferred to UNQU-910). **One fix:**
  SEC-NEW-1 suspended-org members could subscribe to Socket.IO rooms →
  `orgIsActive()` per-scope check in `gateway.ts`. New
  `tests/securityAudit.test.ts` (11 adversarial tests) + suspended-org
  socket regression. Verified: server **460/460 (51 files)**;
  typecheck+build+root build clean.
- 2026-12-10 (session 20): **UNQU-909 performance audit** completed.
  `docs/PERFORMANCE_AUDIT.md` + reusable bench
  `server/src/scripts/perf-bench.ts`. Baseline on isolated replSet:
  issuance seq p50 ~18ms / 25-conc p50 ~740ms p99 ~4.3s (Sequence-doc
  serialization — documented ceiling, invariant preserved); queue ops
  correct under storms; snapshot ~15ms @400; socket fan-out OK.
  **Optimization:** analytics report now shares ONE ProcessLog scan
  (`loadEventLogs`) across 3 sections — report p50 34.6→26.1ms,
  rps 94.9→130.7, identical metrics. Verified: server **460/460**;
  typecheck+build+root build clean.
- 2026-12-13 (session 21): **UNQU-910 production readiness completed +
  re-verified.** A prior session had already produced
  `docs/PRODUCTION_READINESS.md` (release gate, risk register R1–R14,
  recommendation READY WITH EXPLICITLY ACCEPTED RISKS), graceful
  shutdown in `server/src/index.ts`, `react-router-dom@7.18.7`
  (4×high advisories fixed), and production `.env.example` notes — but
  task bookkeeping was never closed. This session independently
  re-verified everything: server typecheck+build clean, client
  typecheck+build clean, server **460/460 (51 files)**, client
  **38/38 (8 files)**, Playwright **14/14** on isolated stack,
  `npm audit` re-run both workspaces (server 13 — mongoose9/zod4-blocked
  + dev-only; client-prod 2 — ws via engine.io-client, dev-only
  exposure), `db:indexes --check` on live dev `unqu` DB → 24/24
  equivalent exit 0, and an independent EJSON
  export→dropDatabase→reimport restore check on live rs0 → PASS
  (counts/indexes/ObjectIds/values identical; scratch DB dropped).
  Installed versions confirmed: mongoose 8.24.12, mongodb driver 6.20.0,
  zod 3.25.76, express 4.22.3, socket.io 4.8.4, react-router-dom
  7.18.7, vite 5.4.21; MongoDB server 9.0.8 replica set rs0,
  Node v24.19.0, npm 11.17.0. OPEN items (documented, non-blocking):
  live POSIX graceful-shutdown signal (R14 — verify `kill -TERM` on
  first Linux deploy), mongodump binary untested locally (R13),
  ProcessLog retention + other owner decisions (PRODUCTION_READINESS
  §19).
- 2026-12-13 (session 22): **UNQU-1001 provider-independent scope done.**
  `server/src/config/index.ts` → exported pure `parseEnv(raw)`; prod
  requires explicit `CLIENT_URL` (localhost default rejected) + rejects
  placeholder `JWT_SECRET`; fail-fast preserved. New
  `GET /api/v1/health/ready` → 503 `SERVICE_UNAVAILABLE` when MongoDB
  `readyState!==1` (liveness `/health` unchanged at 200). Tests:
  `envConfig.test.ts` 9 + health 5 new; server **472/472 (52 files)**;
  typecheck+build clean. Live-verified: `NODE_ENV=production` boot →
  `/health`+`/ready` 200 `db:connected` on rs0; placeholder-JWT prod
  env → exit 1 with sanitized issue. Docs: README production section,
  `.env.example` notes, API_DOCUMENTATION `/health/ready`,
  PRODUCTION_READINESS §4/§13/§14. Status IN_PROGRESS — actual prod
  provisioning blocked on owner infra decisions (PRODUCTION_READINESS
  §19): hosting, MongoDB provider, secret manager, monitoring,
  backup storage/RPO-RTO.
- 2026-12-13 (session 23): **UNQU-1002 prep complete — stack selected +
  MongoDB 8.0 compat PROVEN.** Owner selected: Atlas Free (M0 →
  MongoDB 8.0), Render Free backend, Cloudflare Pages frontend, Render
  env-var secrets, ₹0/mo. New `docs/ATLAS_M0_DEPLOYMENT.md` —
  owner-executable runbook (provisioning, Render shared-egress-CIDR
  network analysis, env contract, verification, ₹0 mongodump backup
  strategy; M0 has no free snapshots). **Full server suite 472/472
  (52 files) PASS on real MongoDB 8.0.0 replica-set binary**
  (`MONGOMS_VERSION=8.0.0 npx vitest run`) — transactions, indexes,
  concurrency, idempotency, tenant isolation all verified on the exact
  server version Atlas Free runs. Driver 6.20 officially supports all
  8.0 features; mongoose 8.24.12 unchanged; no code changes needed.
  PENDING owner actions: Atlas account/cluster (ap-south-1), DB user,
  IP allowlist (Render outbound ranges), Render `MONGODB_URI`, then
  index `--check/--apply` + smoke. Status IN_PROGRESS.

---

## 2. Technology Status

| Technology | Intended | Actually Integrated | Verification |
|---|---|---|---|
| React 18 + react-router-dom 7 | Yes | **Yes** — `client/` app: public pages + `/login` + `/operator*` staff console | `tsc -b` clean; `vite build` OK; 38 RTL tests pass |
| TypeScript (strict) | Yes | **Yes** — both apps, strict mode | `tsc --noEmit`/`tsc -b` clean both sides |
| Vite 5 | Yes | **Yes** — `client/` dev server + build | `vite build` produced dist/ |
| Tailwind CSS v4 | Yes | **Yes** — `@tailwindcss/vite` plugin, `index.css` import | Build includes compiled CSS (6.34 kB) |
| shadcn/ui | Yes | **No** — not initialized; add components per feature need | N/A |
| Node.js + Express 4 | Yes | **Yes** — `server/` Express app factory | `tsc` clean; `node dist/index.js` boots; health 200 |
| MongoDB + Mongoose 8 | Yes | **Yes** — connection module + health `db` status | Live boot: `mongodb connected` (local MongoDB running) |
| Socket.IO 4 | Yes | **Yes** — gateway auth (JWT + lookupToken), org/event/counter/ticket rooms, queue:updated/counter:updated/ticket:updated/ticket:sync, resync | realtime.test.ts + Playwright live-update tests |
| Zod 3 | Yes | **Yes** — env validation + `validate()` middleware | 8 unit tests pass |
| JWT / RBAC | Yes | **Yes** — JWT + `requireAuth` + `tenantContext` + `requirePermission` + `req.tenant`; staff UI uses Bearer JWT (sessionStorage, ADR-011); customer uses lookupToken | 78+ authz/tenant tests + operatorConsole tests pass |
| Vitest | Yes | **Yes** — server (node) + client (jsdom) suites | 437 server + 32 client tests pass |
| Supertest | Yes | **Yes** — server integration tests | full API suite passes |
| React Testing Library | Yes | **Yes** — client component tests for all key screens | 32 tests pass |
| Playwright | Yes | **Yes** — `client/e2e/` isolated-stack E2E (global-setup: replSet+backend+Vite) | 10/10 pass |
| ESLint / Prettier | Yes | **No** — not configured yet | N/A |

---

## 3. Actual Repository Structure

```text
UnQU/
├── .git/                  # initialized 2026-12-05, no commits
├── .github/               # (empty — CI/CD not yet configured)
├── client/                # React + TS + Vite frontend
│   ├── package.json, tsconfig*.json, vite.config.ts, index.html
│   └── src/
│       ├── main.tsx, App.tsx, index.css, vite-env.d.ts, App.test.tsx
│       ├── components/layout/AppLayout.tsx
│       ├── lib/api.ts            # envelope-aware fetch client + ApiError
│       ├── pages/                # Home, Issue, Track, Login, Register, Operator, Counter, admin/*, NotFound
│       └── test/setup.ts
├── server/                # Node + Express + TS backend
│   ├── package.json, tsconfig.json, vitest.config.ts, .env.example
│   ├── src/
│   │   ├── index.ts              # entry: DB connect, HTTP+Socket.IO listen
│   │   ├── app.ts                # createApp() factory (helmet, cors, json, logger, routes, errors)
│   │   ├── config/index.ts       # Zod-validated env (fails fast on invalid)
│   │   ├── config/database.ts    # Mongoose connect (non-fatal on failure)
│   │   ├── controllers/ (health, auth, organization, membership, event, workflow, workflowVersion)
│   │   ├── lib/ (apiResponse, logger, password, jwt, asyncHandler, permissions, tenantScope)
│   │   ├── middleware/ (errorHandler, requestLogger, validate, authenticate,
│   │   │                rateLimit, tenantContext, authorize)
│   │   ├── models/ (user, organization, membership, event, workflow, workflowVersion)
│   │   ├── routes/ (index → createApiRouter, health, auth, organizations, events, workflows, workflowversions)
│   │   ├── schemas/ (auth, organization, membership, event, workflow, workflowVersion — Zod)
│   │   └── services/ (organization, auth, membership, event, workflow, workflowVersion)
│   └── tests/ (22 files, 245 tests)
├── docs/                  # 12 project docs + docs/domain/ (11 UNQU-301 design docs)
├── package.json           # root scripts via concurrently
├── .gitignore             # node_modules, dist, .env, coverage
├── AGENTS.md
├── CURRENT_STATE.md       # this file
├── MASTER_TASKS.md
└── README.md
```

Domain models/services now live under `server/src/models/` and
`server/src/services/` (UNQU-202/203/204).

---

## 4. Implemented Features

| Feature | Status | Relevant Files | Verification |
|---|---|---|---|
| Project scaffold (client+server+root tooling) | VERIFIED | `client/`, `server/`, root `package.json` | Both builds pass; typecheck clean; tests pass; live boot OK |
| Env management with fail-fast validation | VERIFIED | `server/src/config/index.ts`, `.env.example` ×2 | Zod schema; boot exits(1) listing issues; `.env` gitignored |
| API response envelope | VERIFIED | `server/src/lib/apiResponse.ts`, `client/src/lib/api.ts` | 4 unit tests |
| Global error handling + 404 | VERIFIED | `server/src/middleware/errorHandler.ts` | 4 unit + 2 integration tests; no detail leak on 500 |
| Zod request validation middleware | VERIFIED | `server/src/middleware/validate.ts` | 4 unit tests (body/query/params) |
| Structured request/error logging | VERIFIED | `server/src/lib/logger.ts`, `requestLogger.ts` | Observed JSON lines in live boot; URI credentials masked |
| Health endpoint | VERIFIED | `routes/health.routes.ts`, `controllers/health.controller.ts` | Supertest 200 + live `curl` `{"status":"ok","db":"connected"}` |
| Frontend routing shell + layout + 404 | VERIFIED | `client/src/App.tsx`, `components/layout/`, `pages/` | 2 RTL tests; production build OK |
| Socket.IO realtime | VERIFIED | `server/src/socket/gateway.ts`, `lib/realtime.ts`, client `useTicketTracking`/`useOperatorSocket` | JWT + lookupToken handshake auth, org/event/counter/ticket rooms with server-side authz, queue:updated/counter:updated/ticket:updated/ticket:sync, reconnect resync; verified by realtime.test.ts + Playwright live-update tests |
| MongoDB connection | VERIFIED | `server/src/config/database.ts` | Live: `mongodb connected` event logged; non-fatal fallback coded |
| Tenant/identity architecture (UNQU-201) | VERIFIED (docs) | `docs/DOMAIN_MODEL.md`, `DATABASE_SCHEMA.md`, `SYSTEM_ARCHITECTURE.md` §4, `SECURITY_GUIDELINES.md` §3, `DECISIONS.md` (ADR-007) | Cross-doc consistency reviewed; no code to test — enforcement lands UNQU-202+ |
| User model (UNQU-202) | VERIFIED | `server/src/models/user.model.ts`, `server/src/lib/password.ts`, `server/tests/user.model.test.ts`, `tests/password.test.ts`, `tests/helpers/db.ts` | 16 model tests + 6 password tests vs in-memory replSet MongoDB; unique index verified; concurrent dup → 11000; hash excluded from queries/JSON |
| Organization model (UNQU-203) | VERIFIED | `server/src/models/organization.model.ts` | 11 tests: slug normalize/unique-index/reserved/immutable/status |
| Membership model (UNQU-203) | VERIFIED | `server/src/models/membership.model.ts` | 12 tests: refs, roles, statuses, compound unique index, per-org roles, no User embedding |
| Org bootstrap + admin ops (UNQU-203) | VERIFIED | `server/src/services/organization.service.ts` | 15 tests: atomic bootstrap, txn rollback on membership failure, last-admin remove/demote protection (incl. concurrent), reinvite reuse, suspended-org/user rejection, actor authz |
| Auth endpoints + JWT (UNQU-204) | VERIFIED | `routes/auth.routes.ts`, `controllers/auth.controller.ts`, `services/auth.service.ts`, `schemas/auth.schema.ts`, `lib/jwt.ts`, `middleware/authenticate.ts`, `middleware/rateLimit.ts`, `lib/asyncHandler.ts` | 36 new tests (110 total): register standalone/with-org atomic+rollback, dup email 409 + concurrent-safe, mass-assignment rejected, login generic 401s, JWT iss/aud/alg/exp/jti/`av` verified, suspended/deleted/authVersion-bumped rejection, per-IP 429s |
| RBAC + tenant context (UNQU-205) | VERIFIED | `middleware/tenantContext.ts`, `middleware/authorize.ts`, `lib/permissions.ts`, `lib/tenantScope.ts`, `routes/organization.routes.ts`, `controllers/organization.controller.ts`, `schemas/organization.schema.ts` | 25 new tests (135 total): permission matrix, tenant resolution/conflicts/suspension/live-membership, role enforcement on GET/PATCH org, tenant-scoped read/update/delete/aggregation isolation |
| Tenant isolation — members (UNQU-206) | VERIFIED | `services/membership.service.ts`, `controllers/membership.controller.ts`, `schemas/membership.schema.ts`, member routes in `routes/organization.routes.ts`, `models/membership.model.ts` (immutable ownership refs) | 18 new tests (153 total): member list/single scoping, cross-tenant userId → 404 on read/patch/delete, RBAC denial, invite idempotency, LAST_ADMIN via API, immutability, per-org uniqueness |
| Authz verification (UNQU-207) | VERIFIED | `middleware/authorize.ts` (named guard), `middleware/tenantContext.ts` (hex-case normalization), `services/organization.service.ts` (active-org update guard), `tests/{authorize,routeCoverage,tenantLifecycle}.test.ts`, `tests/permissions.test.ts` | 16 new/updated tests (169 total): exhaustive role×permission matrix, wildcard/case denial, requirePermission unit tests, router-stack route→permission coverage (all 7 org routes), per-tenant roles, role-change immediacy, suspended-org service guard |
| Events module (UNQU-302) | VERIFIED | `models/event.model.ts`, `services/event.service.ts`, `schemas/event.schema.ts`, `controllers/event.controller.ts`, `routes/event.routes.ts`, `middleware/tenantContext.ts` (`createParentTenantContext`), event routes in `routes/organization.routes.ts` + `routes/index.ts` | 14 new tests (183 total): model constraints + orgId immutability, CRUD, tokenPrefix default/normalize, mass-assignment rejection, lifecycle transitions + idempotency + 409, cross-tenant 404 on all routes, conflict hints, suspended org, invited membership, operator denial |
| Workflow module (UNQU-303) | VERIFIED | `models/{workflow,workflowVersion}.model.ts`, `services/workflow.service.ts`, `schemas/workflow.schema.ts`, `controllers/workflow.controller.ts`, `routes/workflow.routes.ts`, workflow collection routes in `routes/event.routes.ts`, `routes/index.ts` (+/workflows) | 18 new tests (201 total): atomic create + v1 DRAFT version, txn rollback on version failure, A-13 partial unique index (MongoDB-level 11000 + concurrent activation one-winner), lifecycle + terminal archived, immutability, cross-tenant 404s, RBAC, conflict hints, suspended org |
| Workflow step add (UNQU-304) | VERIFIED | `schemas/workflowVersion.schema.ts`, `services/workflowVersion.service.ts`, `controllers/workflowVersion.controller.ts`, `routes/workflowVersion.routes.ts` (+/workflowversions mount) | 11 new tests (213 total): atomic pipeline append (dup-key filter + position=max+1), 5-way same-key concurrency one-winner, 6-way distinct-key all-succeed unique positions, gap preservation, non-DRAFT 409, cross-tenant 404, mass-assignment 400 |
| Operator Console (UNQU-711) | VERIFIED | `client/src/{auth,pages/{LoginPage,OperatorHomePage,CounterWorkspacePage},hooks/useOperatorSocket,lib/{auth,staff}}`, `components/ProtectedRoute.tsx`, `App.tsx`; backend: `auth.controller.ts` (+memberships on /me), `membership.controller.ts`+`organization.service.ts` (members/accept), `counter.service.ts`+`counter.controller.ts` (`/counters/:id/current`) | server 437/437 (47 files; +3), client 32/32 (7 files; +16), Playwright 10/10 (operator journey via real UI), typecheck+build clean both, root build PASS; ADR-011 token storage |
| Admin Console (UNQU-712) | VERIFIED | `client/src/{components/{AdminRoute,admin/AdminLayout,admin/ui},pages/admin/*,lib/admin.ts}`; `App.tsx` routes; backend: `workflow.controller.ts` (+versions in GET detail), `assignment.{service,controller}.ts`+`counter.routes.ts` (`GET /counters/:id/assignments`) | server 439/439 (48 files; +2 adminSurface), client 38/38 (8 files; +6), Playwright 14/14 (admin journey incl. operator-denied), typecheck+build clean both, root build PASS |
| Registration & onboarding UI | VERIFIED | `client/src/pages/RegisterPage.tsx` (+test), `lib/staff.ts` (`register` + types), `auth/AuthContext.tsx` (`login` returns memberships), `App.tsx` (`/register`), `HomePage.tsx`, `LoginPage.tsx` | client 55/55 (9 files; +13), Playwright 20/20 (incl. register-journey.spec.ts), typecheck+build+root build clean; backend register contract unchanged (UNQU-204) |
| Customer-surface org-status enforcement (UNQU-912) | VERIFIED | `controllers/publicTicket.controller.ts` (`lookupTicket` org guard → uniform 404), `socket/gateway.ts` (customer handshake binds `customerOrgId` + `orgIsActive` for `lookupToken`/`ticketId`; subscribe re-checks live status), `tests/publicTickets.test.ts` (+1 regression) | 31/31 targeted tests PASS; suspended org → lookup 404 + both socket creds rejected + subscribe denied; active-org flows unchanged |

---

## 5. Partially Implemented Features

| Feature | What's missing | Relevant files |
|---|---|---|
| — | None currently tracked as partial; all implemented surfaces verified | — |

---

## 6. Not Implemented Features (all planned)

- ~~Admin Console UI~~ — **done (UNQU-712)**.
- Customer queue history UI (UNQU-706 — backend history API UNQU-413 done;
  blocked on A-03 customer-identity decision for "own tickets" semantics).
- Skip operation UI/semantics (UNQU-408 — backend engine supports SKIPPED;
  endpoint + policy blocked on A-06).
- ~~UNQU-313/911/908/909/910 hardening chain~~ — all done (see history).
- Phase 10 deployment tasks UNQU-1002–1007 — UNQU-1001 provider-independent
  scope done; provisioning blocked on owner infra decisions
  (docs/PRODUCTION_READINESS.md §19).
- Cancel/reinstate endpoints (engine transitions exist; no routes — scope
  decision pending).
- Refresh tokens, password change/reset, logout endpoint (ADR-009;
  `authVersion` supports revocation; sessionStorage per ADR-011).
- CI/CD (`.github/` empty), ESLint/Prettier, shadcn/ui components.
- Graceful-shutdown live POSIX signal check (first Linux deploy — R14);
  `mongodump`/`mongorestore` binary validation on target host (R13).

---

## 7. Known Issues

| Issue | Severity | Notes |
|---|---|---|
| npm audit: server 13 (3 mod/4 high/6 crit), client-prod 2 high | Medium | Re-audited 2026-12-13: criticals/highs are mongodb driver (fix = mongoose 9, breaking), zod <4.6.6 (fix = zod 4, breaking), tinypool/vitest/esbuild/ws (dev-only or non-shipped paths). All catalogued + accepted-risk decisions in docs/PRODUCTION_READINESS.md §5/§18. Do NOT `audit fix --force`. |
| `mongodb-memory-server` postinstall can stall `npm ci` | Low | Its postinstall downloads the default mongod (7.0.24) at install time even though test helpers auto-select the cached 8.0.0 binary. Observed 2026-12-16: client `npm ci` stalled >30 min on slow fastdl.mongodb.org. Workaround: `MONGOMS_VERSION=<cached>` or `MONGOMS_DISABLE_POSTINSTALL=true` before install. Documented in docs/LOCAL_DEVELOPMENT.md §8 + DEFECT_REGISTER §3. |
| esbuild postinstall blocked by npm allow-scripts | Info | Builds/tests still pass (platform binary resolution); approve scripts if issues appear |
| MongoDB connect failure is non-fatal | Info | By design (health/tests work without DB); auth/queue features will fail until DB reachable — revisit error surfacing in Phase 2 |
| **MongoDB must be a replica set** | Medium | UNQU-203 transactions cannot run on standalone mongod. Dev instance is now replica set `rs0` (verified `hello.setName=rs0`, MongoDB 9.0.8). Tests use mongodb-memory-server replSet. Production: provision replica set (UNQU-1002). See ADR-008. |
| mongodb-memory-server binary download | Info | First DB-test run downloads mongod (~cached afterwards); requires network on fresh machines/CI |
| `JWT_SECRET` required at boot even in dev | Info | Fail-fast env validation (min 32 chars since UNQU-204); local `.env` placeholder is 33 chars — replace with generated secret before any real use |
| Auth rate limits are per-instance in-memory | Info | UNQU-204: login/register limiters don't coordinate across app instances; shared store needed if scaled out (ADR-009) |
| No refresh tokens / logout endpoint | Info | Stateless 15-min access tokens; client re-login on expiry. `authVersion` bump = global revocation when password flows land |
| ~~React Router v7 future-flag warnings~~ | — | Resolved — react-router-dom upgraded to 7.18.7 under UNQU-910 |
| No lint/format tooling | Info | `lint` script absent; tsc strict is the current gate |

No application bugs known — feature surface is minimal and fully tested.

---

## 8. Test and Build Status

| Check | Command | Result | Date |
|---|---|---|---|
| Server typecheck | `npm --prefix server run typecheck` | PASS (tsc --noEmit clean) | 2026-12-16 |
| Server build | `npm --prefix server run build` | PASS (dist/ emitted via root build) | 2026-12-16 |
| Server tests | `cd server && npx vitest run` | PASS — server **473/473 (52 files)** on mongodb-memory-server replica set (includes UNQU-912 regression; index-readiness flake fix verified — no recurrence) | 2026-12-16 |
| Client typecheck | `npm --prefix client run typecheck` | PASS (tsc -b clean) | 2026-12-17 |
| Client build | `npm --prefix client run build` | PASS (tsc -b + vite build, dist/ emitted) | 2026-12-17 |
| Client tests | `cd client && npx vitest run` | PASS — **55/55 (9 files)** incl. 13 RegisterPage tests | 2026-12-17 |
| Client E2E | `cd client && npx playwright test` | PASS — **20/20** (isolated replSet + backend + Vite; incl. 6 register-journey tests; no env overrides needed) | 2026-12-17 |
| Root build | `npm run build` | PASS (server tsc + client tsc -b/vite build) | 2026-12-17 |
| Clean install | `npm ci` (root → postinstall → `npm ci` in server+client) | PASS with caveat — server ci clean (269 pkgs); client ci required `MONGOMS_VERSION=8.0.0` after mongodb-memory-server postinstall stalled >30 min downloading default 7.0.24 (documented workaround; DEFECT_REGISTER §3, LOCAL_DEVELOPMENT §8) | 2026-12-16 |
| Dev boot + smoke | `npm run dev` + curl + socket probe | PASS with caveat — Vite :5173 200; backend :4000 health 200 `db:disconnected` because `server/.env` `MONGODB_URI` points at Atlas `unqu-cluster` (unreachable from this network; `/health/ready` correctly 503). Override run `PORT=4101 MONGODB_URI=…rs0` → health+ready 200 `db:connected`, `POST /auth/register` 201 (user+org+membership), invalid socket credential → `unauthorized` | 2026-12-16 |
| Registration manual verification | Browser, all 9 scenarios | PASS — owner-verified 2026-12-17 (standalone, org+admin nav, dup email, dup slug, invalid password, double-submit single account, auto-login, admin console, operator console); independently covered by `register-journey.spec.ts` | 2026-12-17 |
| Lint | none configured | NOT RUN — ESLint/Prettier still absent (UNQU-010 remaining scope; registry installs impractical in this environment) | — |
| Health endpoint (live) | `node dist/index.js` + `curl /api/v1/health` | PASS — `{"status":"ok","db":"connected"}` | 2026-12-07 |
| Auth login (live) | `curl -X POST /api/v1/auth/login` | PASS — generic `401 INVALID_CREDENTIALS` envelope | 2026-12-07 |
| Root scripts | `npm run dev/build/test/typecheck` | Defined; delegates to both packages (not all exercised end-to-end this session) | 2026-12-05 |

---

## 9. Current Development Focus

**Feature-complete, production-gated, and now git-protected.** All product
surfaces (customer, operator, admin), the hardening chain, and the UNQU-912
tenant-status fix are implemented and verified (473 server + 55 client + 20
E2E, all green 2026-12-17). Registration/onboarding UI (`/register`) added
2026-12-17 — standalone accounts and optional org creation both supported. Release gate in `docs/PRODUCTION_READINESS.md`:
**READY WITH EXPLICITLY ACCEPTED RISKS**. Remaining work is Phase 10
deployment (UNQU-1001–1007) requiring owner infrastructure, plus
decision-blocked items (A-03 → UNQU-706, A-06 → UNQU-408, cancel/reinstate
scope). Local dev fully documented (`docs/LOCAL_DEVELOPMENT.md` +
`LOCAL_SETUP.md`).

---

## 10. Next Recommended Task

| Field | Value |
|---|---|
| Task ID | **UNQU-1002 (remaining)** — owner Atlas provisioning, then UNQU-1003 |
| Task name | Owner executes docs/ATLAS_M0_DEPLOYMENT.md §2–§5 (Atlas cluster/user/network, Render env, Pages deploy) |
| Priority | High |
| Status | BLOCKED on owner account actions — all engineering prep verified (MongoDB 8.0 compat proven 472/472) |
| Dependencies | UNQU-1001 cat-A (done); stack selected 2026-12-13 |
| Why next | Database is the first deploy dependency; runbook is complete |
| Expected implementation | Owner provisions Atlas M0 + Render service + Pages site per runbook |
| Acceptance criteria | Per MASTER_TASKS UNQU-1002/1003 |
| Verification | Runbook §6 checklist + PRODUCTION_READINESS §17 smoke |

Deferred-by-decision alternatives: UNQU-706 (needs A-03), UNQU-408 (needs A-06),
cancel/reinstate endpoints (scope decision pending). UNQU-010 residual =
ESLint/Prettier only (lowest-priority hygiene; registry installs impractical
offline).

---

## 11. Session Handoff

| Field | Value |
|---|---|
| Last completed task | **Registration & onboarding UI** — `/register` page, optional org creation, auto-login via existing auth path, membership-based navigation (session 25, 2026-12-17) |
| Current in-progress task | UNQU-1002 provisioning — BLOCKED on owner Atlas/Render/Pages account actions |
| Files created this session | `client/src/pages/RegisterPage.tsx`, `client/src/pages/RegisterPage.test.tsx`, `client/e2e/register-journey.spec.ts` |
| Files modified | `client/src/lib/staff.ts`, `client/src/auth/AuthContext.tsx`, `client/src/App.tsx`, `client/src/pages/HomePage.tsx`, `client/src/pages/LoginPage.tsx`, `client/e2e/global-setup.ts` (test-only rate-limit env), `CURRENT_STATE.md` |
| Outstanding implementation details | Already-connected customer socket inside a ticket room is NOT force-disconnected on org suspension (no kick mechanism; loses access on reconnect — accepted residual); `server/.env` `MONGODB_URI` points at Atlas `unqu-cluster.yc3uvhx.mongodb.net` which timed out from this network on 2026-12-16 — dev DB effectively offline until Atlas allowlist/network fixed or URI repointed to local rs0; ESLint/Prettier absent (UNQU-010) |
| Failed tests | None in final runs — server **473/473 (52 files)** (2026-12-16, unchanged this session), client **55/55 (9 files)**, Playwright **20/20**, typecheck+build clean, client-side 2026-12-17. (E2E initially exposed a real post-register navigation race → fixed via `registeredRef`; and login rate-limit 429s under full-suite load → isolated-stack env override, not a product defect.) (Earlier same-day audit run saw one flaky `organization.model.test.ts` failure — root-caused to async autoIndex and fixed via `Model.init()` await; not reproduced since.) |
| Known blockers | UNQU-706 (A-03), UNQU-408 (A-06), cancel/reinstate scope decision; Phase-10 deploys need owner infra; open risks R1–R14 in docs/PRODUCTION_READINESS.md §18; perf ceiling: per-event Sequence-doc serialization ~20–40 issues/s/event |
| Uncommitted changes | Post-baseline working-tree changes (UNQU-912 + docs + bookkeeping) — awaiting user request to commit |
| Exact next action | **Owner executes `docs/ATLAS_M0_DEPLOYMENT.md` §2–§5**; locally, repoint `server/.env` `MONGODB_URI` to `mongodb://127.0.0.1:27017/unqu?replicaSet=rs0` if Atlas is not yet reachable |
