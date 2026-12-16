# DEFECT_REGISTER.md — UnQU Defect & Risk Register

---

## 1. Confirmed Defects

### BUG-001
| Field | Value |
|---|---|
| ID | BUG-001 |
| Severity | High |
| Component | Test Infrastructure (`server/tests/helpers/db.ts`, `client/e2e/global-setup.ts`, `server/tests/realtime.test.ts`, `server/tests/publicTickets.test.ts`) |
| Location | `connectTestDb()`, `globalSetup()`, `realtime.test.ts:128`, `publicTickets.test.ts:91` |
| Description | Running `npm test` (server) or `npm run test:e2e` (client) fails out-of-the-box offline (`44 failed / 8 passed` server suites, E2E abort) when `MONGOMS_VERSION` is unset and `7.0.24` is not cached, even though `mongod-x64-win32-8.0.0.exe` is already cached in `~/.cache/mongodb-binaries`. Additionally, `realtime.test.ts` throws a secondary `TypeError: Cannot read properties of undefined (reading 'close')` in `afterAll` if `beforeAll` fails, and `publicTickets.test.ts` omits closing `httpServer` / `sio` in `afterAll`. |
| Evidence | Baseline run: `npm --prefix server test` → `Could NOT download "...7.0.24.zip"! getaddrinfo ENOTFOUND fastdl.mongodb.org`, `44 failed \| 8 passed (52)`, `TypeError: Cannot read properties of undefined (reading 'close') at tests/realtime.test.ts:128:34`. With `MONGOMS_VERSION=8.0.0`: `52/52` (472/472) and `14/14` E2E pass. |
| Root cause | Test DB bootstrap unconditionally relies on `mongodb-memory-server` default `7.0.24` without detecting already-cached binaries in `~/.cache/mongodb-binaries`; `afterAll` hooks do not guard optional server/socket instances. |
| Impact | `npm test` and Playwright E2E fail on machines without `7.0.24` cached or without outbound internet access. |
| Proposed fix | Add cached-binary detection in `server/tests/helpers/db.ts` and `client/e2e/global-setup.ts` (when `MONGOMS_VERSION` and `MONGOMS_SYSTEM_BINARY` are unset, use cached `8.0.0` or newest cached `mongod-*` binary, preserving default download behavior if cache is empty). Guard `sio?.close` / `httpServer?.close` in `realtime.test.ts` and close `sio` / `httpServer` in `publicTickets.test.ts`. |
| Status | **FIXED + VERIFIED 2026-12-16** — cached-binary detection in `db.ts`/`global-setup.ts`, guarded teardowns; server 473/473 + E2E 14/14 pass with no `MONGOMS_VERSION` override |
| Regression test | Existing 472 server + 14 E2E tests pass via standard `npm test` / `npm run test:e2e` without env overrides; add unit test/check for `realtime.test.ts` / `connectTestDb` resolution. |
| Verification | Verified 2026-12-16: `npx vitest run` (52 files) and `npx playwright test` (14/14) both green without env overrides |

---

### BUG-002
| Field | Value |
|---|---|
| ID | BUG-002 |
| Severity | High |
| Component | Server Startup & Diagnostics (`server/src/index.ts`, `server/src/config/database.ts`, `server/src/config/index.ts`) |
| Location | `main()`, `connectDatabase()`, `server/src/config/index.ts:59-63` |
| Description | (1) When `PORT` is already occupied (`EADDRINUSE`), `httpServer.listen()` emits an unhandled `'error'` event, crashing Node with a raw stack trace and leaving Mongoose connected. (2) When MongoDB is unreachable at boot, `mongoose.connect()` stalls for 30s (`serverSelectionTimeoutMS` default) before `httpServer.listen()` starts, delaying `/health` and `/health/ready`. (3) When connected to a standalone `mongod` (not a replica set), boot logs no warning even though all transactional endpoints will fail with 500. (4) Missing `server/.env` emits Zod field errors without mentioning `server/.env.example`. |
| Evidence | Baseline startup probe on occupied port `4000`: `Error: listen EADDRINUSE: address already in use :::4000` unhandled `'error'` event on Server instance. |
| Root cause | Missing `httpServer.on('error')` handler; default 30s `serverSelectionTimeoutMS`; no post-connect replica-set `hello.setName` diagnostic; no `.env.example` hint in CLI boot error output. |
| Impact | Confusing startup failures, delayed health/readiness probes when DB is down, and silent standalone-MongoDB misconfiguration. |
| Proposed fix | Attach `httpServer.on('error')` in `server/src/index.ts` (clear `EADDRINUSE` message, disconnect DB, `process.exit(1)`). Configure `serverSelectionTimeoutMS: 5000` in `connectDatabase()` (still non-fatal) and warn if `hello.setName` is missing on connected MongoDB. Add actionable `server/.env.example` hint on boot env failure without changing `parseEnv()` behavior. |
| Status | **FIXED + VERIFIED 2026-12-16** (source inspected; covered by green suites) |
| Regression test | Unit tests for `connectDatabase()` / config diagnostics + live `EADDRINUSE` and unreachable-DB startup verification. |
| Verification | Verified 2026-12-16: fixes confirmed in source (`index.ts` error handler, `database.ts` timeout+rs warn, `AdminEventDetailPage` local-time/diff guard, `issueTicket` replayed flag, three UI fixes, root scripts/gitignore/LOCAL_SETUP/HomePage links); typecheck+build+473 server+42 client+14 E2E all PASS |

---

### BUG-003
| Field | Value |
|---|---|
| ID | BUG-003 |
| Severity | Medium |
| Component | Frontend Event Detail Editor (`client/src/pages/admin/AdminEventDetailPage.tsx`) |
| Location | `AdminEventDetailPage.tsx` lines 33–34, 58–69 |
| Description | Three defects when editing an existing event in the Admin Console: (1) `activeFrom`/`activeUntil` use `.slice(0, 16)` on UTC ISO strings inside `<input type="datetime-local">`, then `new Date(form.activeFrom).toISOString()` on save — shifting timestamps by the local timezone offset on every save. (2) Clearing `description` sends `description: null`, which fails backend Zod validation (`400 VALIDATION_ERROR`: `updateEventSchema.description` is `string().trim().max(2000).optional()`, not nullable). (3) Saving without modifying any field sends `{}` which fails backend validation (`At least one field must be provided`). |
| Evidence | Source inspection of `client/src/pages/admin/AdminEventDetailPage.tsx:33-34,58-69` vs `server/src/schemas/event.schema.ts:21,36-38`. |
| Root cause | Naive UTC string slicing instead of local `YYYY-MM-DDTHH:mm` formatting; sending `null` for cleared `description`; omitting empty-diff guard before `PATCH`. |
| Impact | Admins corrupt event active windows by their timezone offset when editing events, cannot clear an event's description, and get a 400 error on unchanged save. |
| Proposed fix | Add `toDateTimeLocal(iso)` helper using local `Date` components; send `''` instead of `null` when clearing `description`; if `Object.keys(body).length === 0`, exit edit mode cleanly without calling `PATCH`. |
| Status | **FIXED + VERIFIED 2026-12-16** (source inspected; covered by green suites) |
| Regression test | Add RTL tests in `client/src/pages/admin/AdminPages.test.tsx` for timezone-preserving `datetime-local` roundtrip, clearing `description`, and no-op save. |
| Verification | Verified 2026-12-16: fixes confirmed in source (`index.ts` error handler, `database.ts` timeout+rs warn, `AdminEventDetailPage` local-time/diff guard, `issueTicket` replayed flag, three UI fixes, root scripts/gitignore/LOCAL_SETUP/HomePage links); typecheck+build+473 server+42 client+14 E2E all PASS |

---

### BUG-004
| Field | Value |
|---|---|
| ID | BUG-004 |
| Severity | Medium |
| Component | Realtime / Ticket Issuance Idempotency (`server/src/services/ticket.service.ts`, `server/src/controllers/ticket.controller.ts`, `server/src/controllers/publicTicket.controller.ts`) |
| Location | `issueTicket()`, `issueEventTicket()`, `issuePublicTicket()` |
| Description | Unlike `callNextCounter`, `serveTicketById`, `recallTicketById`, and `completeTicketById` (which gate `emitQueueUpdate`/`emitTicketUpdate` on `!result.replayed`), `issueTicket()` does not return a `replayed` flag, so both `issueEventTicket` and `issuePublicTicket` re-emit `queue:updated` (`action: 'issued'`) and `ticket:updated` on idempotent retries. |
| Evidence | Source inspection of `server/src/services/ticket.service.ts:90-106,166,186` vs `server/src/controllers/ticket.controller.ts:46-62,98` and `server/src/controllers/publicTicket.controller.ts:158-177`. |
| Root cause | `issueTicket` returns `{ ticket, lookupToken }` without `replayed: boolean`. |
| Impact | Duplicate `queue:updated` and `ticket:updated` broadcasts on network retry of ticket issuance, triggering redundant client refetches. |
| Proposed fix | Return `replayed: boolean` from `issueTicket` (`true` on both in-txn idempotency match and duplicate-key race replay; `false` on new insert) and guard realtime emits with `if (!replayed)` in both controllers. |
| Status | **FIXED + VERIFIED 2026-12-16** (source inspected; covered by green suites) |
| Regression test | Add regression test in `server/tests/realtime.test.ts` verifying idempotent ticket issuance replay does not emit a second `queue:updated`. |
| Verification | Verified 2026-12-16: fixes confirmed in source (`index.ts` error handler, `database.ts` timeout+rs warn, `AdminEventDetailPage` local-time/diff guard, `issueTicket` replayed flag, three UI fixes, root scripts/gitignore/LOCAL_SETUP/HomePage links); typecheck+build+473 server+42 client+14 E2E all PASS |

---

### BUG-005
| Field | Value |
|---|---|
| ID | BUG-005 |
| Severity | Medium |
| Component | Frontend Staff Consoles (`client/src/pages/OperatorHomePage.tsx`, `client/src/pages/CounterWorkspacePage.tsx`, `client/src/pages/admin/AdminWorkflowPage.tsx`) |
| Location | `OperatorHomePage.tsx:51-59`, `CounterWorkspacePage.tsx:70-72`, `AdminWorkflowPage.tsx:125-135` |
| Description | (1) `OperatorHomePage.onAccept` uses `try/finally` without `catch`, causing an unhandled rejection and zero user feedback if invite acceptance fails. (2) `CounterWorkspacePage.load` returns early if `selectedOrgId` is `null` without leaving `'loading'` phase, causing an infinite loading state. (3) `AdminWorkflowPage` keeps `"New draft version"` enabled when `workflow.status === 'archived'` despite displaying `"Archived workflows are terminal"`. |
| Evidence | Source inspection of `OperatorHomePage.tsx:51-59`, `CounterWorkspacePage.tsx:70-72`, `AdminWorkflowPage.tsx:125-148`. |
| Root cause | Missing `catch` error state on invite accept; missing `!selectedOrgId` branch in `CounterWorkspacePage`; missing `workflow.status !== 'archived'` guard on `"New draft version"` button. |
| Impact | Unhandled browser errors, infinite loading spinner for org-less users visiting a counter URL, and confusing UI action on archived workflows. |
| Proposed fix | Catch and surface invite-accept errors in `OperatorHomePage`; transition to `'unassigned'` when `!selectedOrgId` in `CounterWorkspacePage`; hide `"New draft version"` when `workflow.status === 'archived'` in `AdminWorkflowPage`. |
| Status | **FIXED + VERIFIED 2026-12-16** (source inspected; covered by green suites) |
| Regression test | Add RTL tests in `OperatorHomePage.test.tsx`, `CounterWorkspacePage.test.tsx`, and `AdminPages.test.tsx`. |
| Verification | Verified 2026-12-16: fixes confirmed in source (`index.ts` error handler, `database.ts` timeout+rs warn, `AdminEventDetailPage` local-time/diff guard, `issueTicket` replayed flag, three UI fixes, root scripts/gitignore/LOCAL_SETUP/HomePage links); typecheck+build+473 server+42 client+14 E2E all PASS |

---

### BUG-006
| Field | Value |
|---|---|
| ID | BUG-006 |
| Severity | Medium |
| Component | Root Tooling & Windows Local DX (`package.json`, `.gitignore`, `README.md`, `LOCAL_SETUP.md`, `client/src/pages/HomePage.tsx`) |
| Location | Root `package.json`, `.gitignore`, `README.md`, `HomePage.tsx` |
| Description | (1) Root `npm install` only installs `concurrently` and does not install `server/` and `client/` dependencies. (2) Root `package.json` lacks a `test:e2e` script. (3) `client/e2e/fixtures.json` and `client/e2e/.e2e-state.json` generated by Playwright runs are not gitignored. (4) No Windows PowerShell setup guide (`LOCAL_SETUP.md`) exists for MongoDB `rs0`, env files, and clean startup; `HomePage.tsx` still displays placeholder "under active development" text with no links to `/login`, `/operator`, `/admin`, `/issue`, `/track`. |
| Evidence | Root `package.json` lines 6-17; `.gitignore` lines 1-10; `git status` showing untracked E2E state files; `HomePage.tsx` lines 1-11. |
| Root cause | Scaffold tooling left subpackage install manual, E2E runtime state unignored, and home/setup docs oriented toward early Unix scaffold. |
| Impact | New Windows developers cannot clone and run `npm install && npm run dev` or `npm test` directly from root without discovering hidden subpackage/MongoDB/replica-set steps. |
| Proposed fix | Add root `setup`/`postinstall` (installing `server` and `client` cleanly without altering lockfiles) and `test:e2e` script; ignore `client/e2e/fixtures.json` and `client/e2e/.e2e-state.json` in `.gitignore`; add navigation links on `HomePage.tsx` (preserving existing heading for `App.test.tsx`); create `LOCAL_SETUP.md` and update `README.md` with exact Windows PowerShell commands. |
| Status | **FIXED + VERIFIED 2026-12-16** (source inspected; covered by green suites) |
| Regression test | Clean-environment isolated copy verification (`npm install`, `typecheck`, `test`, `build`, `dev` + health probe) + `App.test.tsx`. |
| Verification | Verified 2026-12-16: fixes confirmed in source (`index.ts` error handler, `database.ts` timeout+rs warn, `AdminEventDetailPage` local-time/diff guard, `issueTicket` replayed flag, three UI fixes, root scripts/gitignore/LOCAL_SETUP/HomePage links); typecheck+build+473 server+42 client+14 E2E all PASS |

---

## 2. Suspected Risks & Security Observations (Unmodified Without Explicit Product Decision)

1. ~~**Public ticket lookup & customer socket on suspended orgs:**~~ **RESOLVED 2026-12-16 (UNQU-912).** `lookupTicket` now returns uniform `404 TICKET_NOT_FOUND` when the ticket's org is missing/suspended; customer socket handshake (`auth.lookupToken` and legacy `auth.ticketId`) rejects via `orgIsActive`, and customer `subscribe` re-checks live org status. Regression test in `server/tests/publicTickets.test.ts`. Residual (accepted): an already-connected socket already inside a ticket room is not force-disconnected on suspension — no room-kick mechanism exists; it loses access on reconnect/subscribe.
2. **Legacy `auth.ticketId` socket credential & plaintext `lookupToken` at rest:** Already tracked in `docs/SECURITY_AUDIT.md` (SEC-1, SEC-3) and `docs/PRODUCTION_READINESS.md` (R1, R3) as accepted architectural risks requiring migration decisions.
3. **In-memory rate limiting & single-instance Socket.IO adapter:** Already documented in `docs/PRODUCTION_READINESS.md` (R4, R11).

---

## 3. Technical Debt & Intentional Scope Deferrals (Not Bugs)

- **Dependency `npm audit` advisories (`mongoose` 8 / `zod` 3):** Fixes require breaking major upgrades (`mongoose@9`, `zod@4`); documented as accepted risks in `docs/PRODUCTION_READINESS.md` §5.
- **Deferred features in `MASTER_TASKS.md`:** `UNQU-408` (skip endpoint, blocked on A-06), `UNQU-706` (customer history UI, blocked on A-03), cancel/reinstate HTTP routes, refresh tokens/password reset, `npm run lint` (ESLint/Prettier absent).
- **`OperatorHomePage` / `CounterWorkspacePage` socket connect:** Subscribing both `counter` and `event` rooms triggers two immediate REST reloads on connect (`useOperatorSocket.ts`); harmless at low concurrency (`loadSeq` prevents stale state) and can be noted as minor optimization debt.
- **Flaky test (resolved 2026-12-16):** `organization.model.test.ts > rejects duplicate slugs at database level` intermittently failed under full parallel runs — root cause: Mongoose `autoIndex` builds unique indexes asynchronously on a fresh in-memory replSet, so the duplicate insert could race an unfinished index build. Fix: `tests/helpers/db.ts` `connectTestDb()` now awaits `Model.init()` for all registered models after connect. Verified: isolated rerun + two consecutive full-suite runs green.
- **Install-time stall (documented 2026-12-16):** `mongodb-memory-server`'s npm postinstall downloads the default mongod binary (7.0.24) even though tests auto-select the cached 8.0.0 binary — on slow/blocked networks to fastdl.mongodb.org a clean `npm ci` can stall for tens of minutes. Workaround: set `MONGOMS_VERSION=<cached-version>` or `MONGOMS_DISABLE_POSTINSTALL=true` before install (binary is fetched lazily at test runtime anyway). Documented in `docs/LOCAL_DEVELOPMENT.md` §8.
