# Security Audit — UNQU-908

Date: 2026-12-10 · Auditor: automated source-driven audit + adversarial
integration testing · Scope: `server/` (Express + Mongoose + Socket.IO),
`client/` (React SPA), deployment configuration.

> A passing test suite does not prove an application is secure. This
document records what was verified by source inspection and automated
tests; it is **not** a substitute for a professional external penetration
test (see §16).

---

## 1. Executive summary

UnQU's security architecture is fundamentally sound: tenant isolation is
enforced server-side from live membership rows, authorization is
default-deny RBAC resolved per request, public customer credentials are
high-entropy random tokens, Socket.IO rooms are resolved server-side,
and error responses are non-enumerating. The audit confirmed the design
holds under adversarial testing.

**One real weakness was found and fixed** (SEC-NEW-1: suspended-org
members could keep subscribing to Socket.IO rooms — REST parity gap,
LOW). Historical findings SEC-1..SEC-8 were revalidated; two remain
open as documented, bounded risks (plaintext lookupToken at rest;
legacy ticketId socket credential) requiring migration decisions rather
than silent fixes. Dependency audit surfaced vulnerabilities almost
entirely in dev tooling or requiring breaking upgrades — tracked for
UNQU-910.

## 2. Scope and methodology

- Full source inspection of auth, tenant-context, permission, socket
  gateway, public controllers, idempotency, realtime emission, error
  handling, app wiring.
- `npm audit` on server (prod+dev) and client (prod+dev).
- Revalidation of SEC-1..SEC-8 against current code.
- New adversarial tests: `server/tests/securityAudit.test.ts` (11 tests)
  + suspended-org socket regression in `realtime.test.ts`.
- Existing suites re-run as regression: auth (21), tenantIsolation (8),
  realtime (11), publicTickets (8), routeCoverage, counterAuthz, etc.

## 3. Security architecture map

| Boundary | Mechanism | Verified |
|---|---|---|
| Authentication | JWT HS256, iss/aud/exp enforced; live User check (status + authVersion) per request AND per socket handshake | YES — alg-confusion/iss/aud/expiry tests pass |
| Authorization | `requireAuth → tenantContext/parentTenantContext → requirePermission`; role→permission map; OPERATOR counter-assignment live check | YES |
| Tenant isolation | Org resolved server-side from route param or parent resource; conflicting client org IDs → 400; uniform 404 | YES — tenantIsolation 8-test matrix |
| Public API | No auth; zod strict validation; per-IP rate limit; uniform 404 lookup; customer-safe DTO (no internal ids) | YES |
| Socket.IO | Handshake JWT or lookupToken/ticketId credential; server-built room names; per-subscribe membership (+ now org-status) check; customer sockets bound to one ticket | YES |
| Data | Mongoose + zod `.strict()` schemas; parameterized queries; transactions for queue ops; append-only ProcessLog | YES |
| Edge | helmet, CORS single-origin, 1mb JSON limit, envelope errors, no stack leaks | YES |

## 4. Assets and trust boundaries

Assets: customer lookupTokens, ticket data, org/membership/role data,
workflow config, ProcessLog history, staff credentials, JWT secret,
MongoDB URI. Trust boundaries: internet→public API; customer→socket;
staff JWT→tenant context; service→MongoDB.

## 5. Threat model (condensed)

Actors: unauthenticated internet user, malicious org member, OPERATOR
seeking escalation, compromised staff account, attacker with leaked
lookupToken, multi-tenant attacker with foreign resource IDs.

| Scenario | Result |
|---|---|
| Cross-tenant read/write via direct IDs | BLOCKED — uniform 404, tested |
| IDOR via parent-child ID mixing | BLOCKED — tenantIsolation suite |
| Privilege escalation (OPERATOR→admin, assignment bypass) | BLOCKED — permission map + live assignment check; ORG_ADMIN bypass is documented intent |
| Auth bypass (alg confusion, wrong iss/aud, expired, suspended, authVersion) | BLOCKED — all tested |
| Customer ticket enumeration | BLOCKED — 256-bit lookupToken, uniform 404, rate-limited |
| Lookup-token theft | PARTIAL — plaintext at rest (SEC-1, open) |
| Public issuance abuse | MITIGATED per-IP; multi-IP unbounded (SEC-2, open) |
| Rate-limit bypass via XFF spoof | BLOCKED — `trust proxy` unset, req.ip is socket IP |
| Socket room abuse / forged room names | BLOCKED — server-built rooms, membership+org checks |
| Customer socket accessing foreign resources | BLOCKED — bound-ticket-only, tested |
| Idempotency replay after revocation | BLOCKED — replay re-runs full authz middleware |
| Mass assignment / NoSQL injection | BLOCKED — zod `.strict()`, tested |
| Sensitive disclosure (hashes, secrets, stacks, internal ids) | BLOCKED — DTOs + error envelope tested |
| DoS via oversized payloads | MITIGATED — 1mb body cap; zod dep vuln noted |
| Suspended-org realtime access | **WAS OPEN → FIXED (SEC-NEW-1)** |

## 6. Historical findings revalidation

| ID | Status | Evidence |
|---|---|---|
| SEC-1 raw lookupToken | **STILL OPEN — accepted risk, deferred** | `ticket.service.ts` stores `randomBytes(32).base64url` plaintext; unique sparse index. 256-bit entropy, single-ticket scope, read-only-ish impact (status/position/updates). Hash-at-rest is feasible (deterministic SHA-256 lookup) but requires migration + client re-issue strategy → architecture decision, not a silent fix. |
| SEC-2 public issuance abuse | **STILL OPEN — bounded** | `publicLimiter` 60/15min per IP, in-memory. Multi-IP distributed abuse can inflate sequences/ProcessLogs; no per-event cap exists (product decision needed — arbitrary caps rejected per task rules). |
| SEC-3 legacy `auth.ticketId` socket credential | **STILL PRESENT — accepted, deprecation path documented** | `gateway.ts` retains it for client compatibility. ObjectId ≈ 2^72+ entropy, not enumerable; grants only the bound ticket's own room — same data the ticket's lookupToken grants. Current clients use lookupToken (UNQU-701). Recommend removal in a future contract version. |
| SEC-4 in-memory rate limiting | **CONFIRMED — accepted** | express-rate-limit MemoryStore; per-instance only. Consistent with single-instance deployment + in-memory socket.io adapter (both documented). Requires Redis adapter + shared store together if horizontally scaled — deferred to deployment task. |
| SEC-5 no refresh tokens | **ACCEPTED DESIGN (ADR-009)** | 15m JWT + `authVersion` revocation on password change; live user check per request. Token theft window ≤15m. |
| SEC-6 idempotency replay | **NOT VULNERABLE** | Tenant+operation+scope+key unique; fingerprint conflict → 409; replay executes inside fresh authz middleware — revoked permissions deny before replay. |
| SEC-7 ORG_ADMIN assignment bypass | **INTENTIONAL** | Documented admin privilege; membership still required; counter ops for OPERATOR require live assignment. |
| SEC-8 security testing gaps | **PARTIALLY ADDRESSED** | This audit added adversarial REST/socket/public tests; dependency audit run. Still no professional pen test or automated SAST/DAST — see §16. |

## 7. New findings register

### SEC-NEW-1 — Suspended-org members retain Socket.IO room access — FIXED

- **Severity:** LOW (was reproducible: subscribe succeeded for suspended org)
- **Component:** `server/src/socket/gateway.ts` `authorizeSubscribe`
- **Root cause:** subscribe authz checked membership `status` but never
  `Organization.status`, unlike REST `tenantContext` (403
  ORGANIZATION_SUSPENDED).
- **Impact:** members of a suspended org could subscribe to
  org/event/counter/ticket rooms and receive `ticket:sync` /
  `ticket:updated` / `queue:updated` data, bypassing the suspension
  boundary for read-side realtime data.
- **Fix:** `orgIsActive()` check added per scope resolution (live read,
  consistent with per-request REST semantics). Regression test:
  realtime.test.ts "UNQU-908: suspended org members cannot subscribe to
  any room scope" — verifies deny-all scopes while suspended and
  restore-on-reactivation.

### SEC-NEW-2 — zod <4.6.6 memory-exhaustion advisory — DOCUMENTED

- **Severity:** LOW (real-world exposure limited)
- **Component:** server `zod@3.25.76`
- **Advisory:** GHSA-mrhx-c7xc-m3w5 — memory exhaustion validating
  oversized constrained collections.
- **Mitigation in place:** `express.json({limit:'1mb'})` caps input
  size; schemas don't declare huge array constraints.
- **Action:** track upgrade (3.x line or 4.x migration) in UNQU-910;
  breaking-change upgrade not justified by current exposure.

### SEC-NEW-3 — mongodb driver advisories (mongoose 8 pinned) — DOCUMENTED

- **Severity:** MEDIUM (dependency risk, low exploitability here)
- **Advisories:** GHSA-qmhq-mh7j-xr7c (SRV redirect), GHSA-77w5-j825-v4qm
  (timeout reply exposure) — fixed only in driver ≥7.8 / mongoose 9.
- **Exploitability:** requires attacker-influenced `mongodb+srv` URI or
  specific server conditions; our URI is operator-controlled env config.
- **Action:** mongoose 9 upgrade is breaking → deferred to UNQU-910
  planning; mongodb-memory-server flagged transitively (dev-only).

### SEC-NEW-4 — react-router-dom 6.x advisories — DOCUMENTED

- **Severity:** LOW
- **Advisories:** open-redirect via backslash/tab in `<Link>`/
  `useNavigate` (CVE-2025-68470 bypass, GHSA-wrjc-x8rr-h8h6,
  GHSA-7m2v-44vx-v55w), SSR hydration constructor injection (N/A — SPA,
  no SSR), ReDoS in matchRoutes (GHSA-x8j4-g9rr-8j87).
- **Exploitability:** `LoginPage` navigates only to
  `location.state.from` = internal `location.pathname` — external URLs
  not reachable through the app's own flows.
- **Action:** upgrade to react-router-dom 7.x in UNQU-910.

### Informational

- Dev-only vulnerabilities (vitest/tinypool/vite/esbuild/ws via
  socket.io-client) — not shipped to production; upgrade with toolchain.
- `queue:updated` payload includes internal ticket `id` — emitted only to
  staff-authorized rooms; acceptable.
- `org:` socket scope has no emitters — reserved; harmless.
- `trust proxy` unset: correct default (prevents XFF spoofing of rate
  limits); operators must set it explicitly if deploying behind a proxy,
  else all clients share one rate-limit bucket — noted for UNQU-910.
- lookupToken travels in `trackingUrl` query param → may appear in
  browser history/proxy logs; standard trade-off for shareable links.

## 8. Remediation details

| Change | File | Why |
|---|---|---|
| `orgIsActive()` + per-scope check | `server/src/socket/gateway.ts` | SEC-NEW-1 — REST suspension parity |
| Suspended-org subscribe regression | `server/tests/realtime.test.ts` | proves deny + restore |
| Adversarial suite (11 tests) | `server/tests/securityAudit.test.ts` | suspended user, authVersion, removed membership, public rate-limit 429, NoSQL params, mass-assignment, cross-event/cross-tenant lookup+ops, DTO leakage, TENANT_MISMATCH, malformed IDs |

No API contracts, tenant rules, queue semantics, or idempotency behavior
changed. `authorizeSubscribe` gained one indexed `Organization` read per
staff subscribe — negligible.

## 9. Dependency and configuration audit

- Server prod deps: express 4, mongoose 8, socket.io 4, zod 3, jsonwebtoken
  9, helmet 8, cors 2, express-rate-limit 8, dotenv 16 — all current
  majors; flagged items above.
- `npm audit --prefix server`: 14 (3 mod / 5 high / 6 crit) — criticals
  are mongodb driver (mongoose-9-blocked) + tinypool (vitest dev-only).
- `npm audit --prefix client --omit=dev`: 5 (1 mod / 4 high) —
  react-router-dom + ws (socket.io-client, devDep path).
- Config: env zod-validated; JWT min-32-char secret enforced;
  `JWT_EXPIRES_IN` 15m; CORS single origin; helmet defaults; no cookies
  (Bearer tokens in sessionStorage — XSS-exfiltratable but no CSRF
  surface); secrets never logged (error handler logs message only).

## 10. Accepted risks / deferred remediation

- SEC-1 lookupToken plaintext — needs hash-at-rest migration decision.
- SEC-2 multi-IP issuance abuse — needs product-level per-event policy.
- SEC-3 legacy ticketId socket credential — deprecation timeline.
- SEC-4/SEC-5 — documented architectural decisions (single instance,
  ADR-009).
- mongoose 9 / react-router 7 / zod upgrades — UNQU-910.
- Distributed rate limiting + socket.io Redis adapter — only if
  horizontal scaling is adopted.

## 11. Residual risks

No CRITICAL or HIGH confirmed vulnerabilities. Remaining MEDIUM: mongodb
driver advisories (low exploitability, upgrade deferred). Professional
external penetration test still recommended before public launch —
automated tests cannot cover business-logic abuse, race conditions
beyond tested paths, or infra-layer misconfiguration.

## 12. Verification evidence

- `npx vitest run tests/securityAudit.test.ts tests/realtime.test.ts` —
  22/22 (incl. new suspended-org test).
- Full server suite: see CURRENT_STATE.md (updated post-run).
- `npm audit` outputs as summarized in §9.
