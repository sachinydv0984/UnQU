# AUDIT_REPORT.md — UnQU Phase 0 Repository & Architecture Audit

**Audit Date:** 2026-12-14  
**Auditor:** Autonomous Engineering Team  
**Scope:** Full-stack repository discovery (`client/`, `server/`, `docs/`, root tooling, local environment, Git state).

---

## 1. Repository Overview

UnQU is a configurable, event-based, multi-tenant queue management platform implemented as a modular monolith with two TypeScript packages (`server/` and `client/`) coordinated from the root `package.json`.

- **Root (`/`):** `package.json` (`concurrently ^9.1.0`), `package-lock.json`, `.gitignore`, `AGENTS.md`, `CURRENT_STATE.md`, `MASTER_TASKS.md`, `README.md`, `docs/` (17 top-level docs + 12 files under `docs/domain/`), empty `.github/`.
- **Backend (`server/`):** Node.js + Express 4 + TypeScript (strict, ESM `NodeNext`), Mongoose 8 / MongoDB (replica set required for transactions), Zod 3 validation, HS256 JWT + RBAC (`ORG_ADMIN`, `OPERATOR`), Socket.IO 4 real-time gateway, Vitest + Supertest + `mongodb-memory-server` test suite (52 test files, 472 tests).
- **Frontend (`client/`):** React 18 + TypeScript (strict) + Vite 5 + Tailwind CSS v4 + `react-router-dom` v7 + `socket.io-client` 4, Vitest + React Testing Library unit/component suite (8 files, 38 tests), Playwright E2E suite (3 specs, 14 tests).

---

## 2. Initial Git Status

Inspected via `git status` and `git log -n 10 --oneline`:
- Branch: `master` (unborn — **no commits yet**; `git log` returns `fatal: your current branch 'master' does not have any commits yet`).
- All repository files are currently untracked (`AGENTS.md`, `CURRENT_STATE.md`, `MASTER_TASKS.md`, `README.md`, `.gitignore`, `package.json`, `package-lock.json`, `client/`, `docs/`, `server/`).
- Generated Playwright runtime artifacts `client/e2e/.e2e-state.json` and `client/e2e/fixtures.json` exist untracked and are not ignored in `.gitignore`.
- Pre-existing local `.env` exists at `server/.env` (gitignored, not modified; configured with `PORT`, `NODE_ENV`, `CLIENT_URL`, `MONGODB_URI`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `LOG_LEVEL`).

---

## 3. Existing Development Configuration

- **Node.js:** `v24.19.0`
- **npm:** `11.17.0`
- **Local MongoDB:** MongoDB Server 9.0 installed at `C:\Program Files\MongoDB\Server\9.0\bin\mongod.exe`, configured with `replSetName: "rs0"` on `127.0.0.1:27017`. Verified active and writable primary (`{"setName":"rs0","isWritablePrimary":true,"me":"127.0.0.1:27017"}`).
- **Cached `mongodb-memory-server` binaries (`%USERPROFILE%\.cache\mongodb-binaries`):** `mongod-x64-win32-8.0.0.exe` (and stale `7.0.24.lock`; `7.0.24` binary absent).
- **Active local processes observed at discovery:** Existing dev backend on `:4000` (health `db: connected`) and frontend on `:5173`.
- **Database index state (`db:indexes -- --check`):** 24/24 schema-declared indexes equivalent, 0 missing, 0 conflicting, 0 unexpected.

---

## 4. Actual Architecture & Execution Paths

### 4.1 Startup & Configuration Flow
1. `server/src/index.ts` loads `server/src/config/index.ts` (`import 'dotenv/config'` + Zod `parseEnv(process.env)`). Invalid/missing env vars print to `stderr` and `process.exit(1)`.
2. `connectDatabase()` (`server/src/config/database.ts`) connects Mongoose (`mongoose.connect(config.MONGODB_URI)`), catching connection errors non-fatally so `/api/v1/health` still serves.
3. `createApp()` (`server/src/app.ts`) wires `helmet`, single-origin `cors({ origin: config.CLIENT_URL, credentials: true })`, `express.json({ limit: '1mb' })`, `requestLogger`, `/api/v1` router (`createApiRouter`), `notFoundHandler`, and `errorHandler`.
4. `httpServer` wraps Express; `SocketIOServer` attaches via `attachSocketGateway(io)` and `setRealtimeIo(io)`.
5. `httpServer.listen(config.PORT)` starts listening; `SIGTERM`/`SIGINT` handlers drain Socket.IO, HTTP server, and Mongoose with a 10s force-exit timeout.

### 4.2 Frontend-to-Backend Communication
- Vite dev server (`client/vite.config.ts`) listens on `:5173` and proxies `/api` and `/socket.io` (`ws: true`) to `VITE_API_TARGET ?? 'http://localhost:4000'`.
- `client/src/lib/api.ts` sends `fetch` requests to `VITE_API_URL ?? ''` + path, attaching `Authorization: Bearer <token>` from `sessionStorage` (`client/src/lib/auth.ts`, ADR-011), and unwrapping `{ success: true, data }` / throwing `ApiError` on `{ success: false, error }`.
- Staff auth state lives in `client/src/auth/AuthContext.tsx`, initialized from `/api/v1/auth/me` (returning `user` + `memberships`).

### 4.3 Backend Routing, Authentication & Authorization Flow
All routes mount under `/api/v1` (`server/src/routes/index.ts`):
- **Public / Health:** `/health`, `/health/ready`, `/auth/register`, `/auth/login`, `/public/events/:eventId/tickets`, `/public/tickets/lookup` (rate-limited via `express-rate-limit`).
- **Auth-only:** `/auth/me`, `/organizations/:orgId/members/accept` (`requireAuth` checks HS256 JWT `iss`/`aud`/`exp` + live `User.status === 'active'` and `User.authVersion === claims.av`).
- **Org-scoped (`tenantContext`):** `requireAuth` → `validate` → `tenantContext` (validates `:orgId`, rejects conflicting `x-organization-id`/query/body `organizationId` with `400 TENANT_MISMATCH`, verifies active `Organization` and active `Membership`, attaches `req.tenant = { userId, organizationId, role }`) → `requirePermission(...)` → `asyncHandler(controller)`.
- **Parent-resource tenant resolution (`createParentTenantContext`):** Used by `/events/:eventId*`, `/workflows/:workflowId*`, `/workflowversions/:versionId*`, `/counters/:counterId*`, `/tickets/:ticketId*`. Resolves owning `organizationId` from parent document, runs `assertTenantAccess`, returns uniform `404 <RESOURCE>_NOT_FOUND` on missing or cross-tenant access.

### 4.4 Queue Engine & Database Interaction Flow
- **Ticket issuance (`issueTicket`):** Single MongoDB transaction (`session.withTransaction`): verifies active Event + active window, active Workflow + PUBLISHED `activeVersionId`, checks `idempotencyKey` replay/conflict, finds first enabled step, `$inc` on `sequences` (`_id = "event:<eventId>:token"`), creates `Ticket` (immutable `workflowVersionId` pin + 32-byte `lookupToken`) + `ProcessLog` (`ticket.issue`).
- **Call-next (`callNext`):** Single transaction: verifies active Counter + OPERATOR `OperatorAssignment` (`hasActiveCounterAssignment`, bypassed for `ORG_ADMIN`), scans `WAITING` candidates sorted by `(stepEnteredAt, sequence)`, validates two-sided eligibility (`counter.stepKeys` AND pinned-version `step.counterIds`), conditionally updates `{ _id, organizationId, status: 'WAITING' } → 'CALLED'`, writes `ProcessLog` (`ticket.called`).
- **Serve / Recall / Complete:** Single transaction (`runIdempotent` when `Idempotency-Key` header is supplied): checks `assertTicketCounterAccess` via latest `ticket.called` `ProcessLog`, executes conditional `findOneAndUpdate` + `ProcessLog` write (`completeTicket` advances to next enabled step by `position` on pinned version or transitions to `DONE`).
- **Analytics (`analytics.service.ts`):** Pure derivations over single-scan `ProcessLog` history (`loadEventLogs`) + `Ticket` aggregation (`getQueueStatistics`) scoped by `organizationId`.

### 4.5 Socket.IO Communication Flow
- `attachSocketGateway` authenticates either staff JWT (`auth.token`) or customer ticket credential (`auth.lookupToken` or legacy `auth.ticketId`).
- Server resolves resource ownership, active `Organization.status`, `Membership`, and (for `OPERATOR` counter rooms) `hasActiveCounterAssignment` before joining `org:<orgId>`, `event:<orgId>:<eventId>`, `counter:<orgId>:<counterId>`, or `ticket:<ticketId>`.
- Ticket rooms emit `ticket:sync` on join; post-commit controllers emit `queue:updated`, `counter:updated`, and `ticket:updated` (`stateChangedAt` from `ticket.updatedAt`).
- Client `useTicketTracking` orders updates via `decideTicketState` (`stateChangedAt`) and refetches authoritative lookup on conflict or transition; `useOperatorSocket` triggers REST snapshot refetch on `queue:updated` / `counter:updated`.

---

## 5. Initial Observations & Identified Risks

1. **Confirmed Test-Runner / Clean Offline Blocker (`mongodb-memory-server`):** Default `vitest run` in `server/` and `playwright test` in `client/` fail when `MONGOMS_VERSION` is not set and `7.0.24` is not cached locally (44/52 server suites fail offline), whereas `mongod-x64-win32-8.0.0.exe` is already cached and passes 472/472 server tests and 14/14 E2E tests when `MONGOMS_VERSION=8.0.0` is supplied.
2. **Confirmed Server Startup Error-Handling Gap (`EADDRINUSE` / DB Diagnostics):** `server/src/index.ts` lacks an `httpServer.on('error')` handler (crashes with raw unhandled EventEmitter error on occupied port, leaving DB connected); `connectDatabase()` uses Mongo's default 30s selection timeout before HTTP server binds and does not warn if connected to a standalone non-replica-set `mongod`.
3. **Confirmed Frontend Event-Edit Defects (`AdminEventDetailPage.tsx`):** UTC-to-`datetime-local` slicing shifts event windows by the local timezone offset on every edit; clearing `description` sends `null` which fails backend Zod string validation (`400 VALIDATION_ERROR`); saving with no changes sends `{}` which fails `400 VALIDATION_ERROR`.
4. **Confirmed Realtime Idempotency Replay Defect (`ticket.service.ts` + issuance controllers):** `issueTicket()` does not report `replayed: boolean`, causing `issueEventTicket` and `issuePublicTicket` to re-emit `queue:updated` and `ticket:updated` on idempotent retries (inconsistent with `callNext`, `serve`, `recall`, `complete`).
5. **Confirmed Frontend Error/State Handling Gaps:** `OperatorHomePage.tsx` `onAccept` lacks error handling (`try/finally` without `catch`); `CounterWorkspacePage.tsx` stays stuck in `loading` if `selectedOrgId` is null; `AdminWorkflowPage.tsx` leaves `"New draft version"` enabled on archived workflows.
6. **Confirmed Local DX Gaps:** Root `npm install` does not install `server/` or `client/` dependencies; root has no `test:e2e` script; `client/e2e/fixtures.json` and `.e2e-state.json` are not gitignored; Windows PowerShell setup (`LOCAL_SETUP.md`) for MongoDB `rs0` and env setup is missing.
7. **Suspected / Documented Accepted Risks (Not Changed Without Evidence/Decision):**
   - `publicTicket.controller.ts` `lookupTicket` and customer Socket.IO auth do not re-check `Organization.status === 'active'` for already-issued tickets.
   - Open product/security items already documented in `docs/PRODUCTION_READINESS.md` §18 (R1–R14, e.g., plaintext `lookupToken` at rest, legacy `auth.ticketId` socket credential, in-memory rate limits, `npm audit` major-version-blocked advisories, unimplemented `UNQU-408` skip endpoint and `UNQU-706` customer history UI).

---

## 6. Planned Audit Coverage

- Phase 1: Establish exact baseline results in `VERIFICATION_BASELINE.md`.
- Phase 2–3: Record confirmed defects in `DEFECT_REGISTER.md` with reproduction evidence.
- Phase 4: Implement minimal-risk fixes (P0 → P1 → P2 → P3) with regression tests.
- Phase 5–6: Improve root scripts, Windows PowerShell setup (`LOCAL_SETUP.md`, `README.md`, `.gitignore`, `.env.example`), and run clean-environment simulation.
- Phase 7–9: Run full regression suite (unit, integration, concurrency, security, Playwright E2E, typecheck, production builds), populate `TEST_COVERAGE_MATRIX.md`, perform independent final review, and synchronize `CURRENT_STATE.md` / `MASTER_TASKS.md`.
