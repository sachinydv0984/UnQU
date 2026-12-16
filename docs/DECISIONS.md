# DECISIONS.md — UnQU Architecture Decision Records

> Only decisions actually made are recorded as ACCEPTED. Everything below is
> **PROPOSED** — pending user/architecture review. Do not treat PROPOSED items as
> binding until marked ACCEPTED.

---

## ADR-001 — Multi-Tenancy Model

- **Date:** 2026-12-05
- **Status:** ACCEPTED (user-approved 2026-12-05)
- **Context:** UnQU may serve multiple independent organizations (colleges, hospitals,
  government offices, banks). User's stated long-term direction: multi-tenant SaaS.
- **Problem:** Single-org vs. multi-tenant SaaS fundamentally shapes schema
  (`organizationId` everywhere), auth (membership roles), API scoping, socket rooms,
  and testing.
- **Options:**
  - **A. Single-organization** — simplest; one deployment per customer. Revisit cost: high if SaaS needed later.
  - **B. Multi-tenant SaaS (shared DB, `organizationId` scoping)** — one deployment,
    tenant column on all org-owned docs, backend-enforced isolation. Moderate complexity.
  - **C. Database-per-tenant** — strongest isolation, operational overhead, cross-tenant analytics hard.
- **Selected (proposed):** **B** — shared DB with mandatory `organizationId` scoping,
  membership-based roles, room isolation `org:<id>`/`event:<id>`. Aligns with user
  direction; avoids per-tenant ops burden of C.
- **Reason:** Matches product vision ("multiple organizations, events, environments")
  at reasonable complexity; isolation enforced in services + tests (UNQU-206/907).
- **Trade-offs:** Shared blast radius; requires discipline in every query; noisy-neighbor
  risk at scale (acceptable for MVP).
- **Consequences:** All org-owned schemas carry `organizationId`; tenant middleware;
  cross-tenant test suite mandatory; SUPER_ADMIN role deferred.
- **Related tasks:** UNQU-201, 206, 207, 302, 907; DATABASE_SCHEMA.md, SECURITY_GUIDELINES.md §3.
- **Implementation notes (UNQU-201, 2026-12-05):** Architecture detailed in
  DOMAIN_MODEL.md §1/§3, DATABASE_SCHEMA.md §1–5, SYSTEM_ARCHITECTURE.md §4,
  SECURITY_GUIDELINES.md §3. Refinements recorded as ADR-007 (room naming,
  membership lifecycle). No change to the approved model.

## ADR-002 — Repository Layout

- **Date:** 2026-12-05
- **Status:** ACCEPTED (user-approved 2026-12-05)
- **Context:** Greenfield repo; need client/server organization.
- **Options:**
  - **A. `client/` + `server/` folders**, separate package.json each (npm workspaces optional).
  - **B. Monorepo tooling (Turborepo/Nx)** — premature for current size.
  - **C. Single package.json** — couples frontend/backend deps; not recommended.
- **Selected (proposed):** **A** — `client/` (Vite React TS) + `server/` (Node Express TS),
  root package.json with convenience scripts (`dev`, `build`, `test`) delegating to
  workspaces or `concurrently`. Add workspaces only if dep sharing demands it.
- **Reason:** Simplest structure matching the intended stack; no extra tooling.
- **Trade-offs:** Two toolchains to configure; root scripts must orchestrate.
- **Related tasks:** UNQU-009, 101, 102.

## ADR-003 — Workflow Step Storage (embedded vs. collection)

- **Date:** 2026-12-05
- **Status:** **ACCEPTED** (confirmed by owner 2026-12-08 via UNQU-303 A-01 approval)
- **Context:** Published workflow versions are immutable; steps belong to a version.
- **Options:** embed `steps[]` in `workflowversions` doc vs. separate `workflowsteps` collection.
- **Selected (proposed):** **Embedded snapshot** — immutability makes embedding safe;
  single-document read resolves a ticket's whole journey; no orphan references.
- **Trade-offs:** Larger version docs (fine at expected scale); can't query "all events
  using step X" efficiently (unlikely need).
- **Related tasks:** UNQU-301, DATABASE_SCHEMA.md §2.

## ADR-004 — Queue Concurrency Mechanism

- **Date:** 2026-12-05
- **Status:** PROPOSED
- **Context:** Simultaneous call-next must never double-assign (REQ-QM-008).
- **Options:** MongoDB transactions everywhere; distributed locks (Redis); atomic
  conditional single-doc updates + unique indexes.
- **Selected (proposed):** **Atomic conditional updates** (`findOneAndUpdate` with
  status guard) + unique indexes + idempotency keys; evaluate transactions only for
  multi-doc atomicity gaps discovered in UNQU-411 testing.
- **Reason:** Simplest mechanism satisfying the invariant; avoids infra (Redis) and
  replica-set transaction requirements where single-doc atomicity suffices.
- **Trade-offs:** ProcessLog write may need same-txn handling — open sub-decision in
  UNQU-411; document final choice in QUEUE_ENGINE.md §9.
- **Related tasks:** UNQU-403, 405, 411, 412, 905.

## ADR-005 — Customer Authentication Model

- **Date:** 2026-12-05
- **Status:** PROPOSED
- **Context:** REQ-CX-006 — should customers log in, or is the token itself the credential?
- **Options:** anonymous token-lookup (QR/code) vs. customer accounts.
- **Selected (proposed):** **Token-as-credential for MVP** — lookup by event+token
  (unguessable enough if sequence is per-event random suffix — decide format in
  UNQU-402); customer accounts optional later for history/notifications.
- **Trade-offs:** Simpler UX; history privacy relies on token secrecy; add accounts if
  abuse appears.
- **Related tasks:** UNQU-402, 701–706, REQ-CX-005/006.

## ADR-006 — Workflow Templates Across Events

- **Date:** 2026-12-05
- **Status:** PROPOSED (deferred decision)
- **Context:** Reuse "Registration→Verification→Entry" across events?
- **Selected (proposed):** **Per-event workflows only for MVP**; templates post-MVP if
  duplication pain appears.
- **Related tasks:** UNQU-303 (design should not preclude templates — keep `eventId`
  nullable in schema design review).

## ADR-007 — Tenant Context Resolution & Real-Time Room Naming

- **Date:** 2026-12-05
- **Status:** PROPOSED (defined during UNQU-201; confirm at UNQU-602/603 implementation)
- **Context:** ADR-001 fixes shared-DB tenancy but not *how* org context is
  resolved per request or how socket rooms are named/authorized.
- **Decision (proposed):**
  - REST: JWT identifies user only; tenant middleware resolves target org
    (route param or parent-resource lookup), verifies `active` membership +
    `active` org, attaches `req.tenant`. Services take org scope only from
    `req.tenant` — client-supplied org IDs are lookup hints, never authority.
  - Sockets: handshake JWT → `socket.userId`; every room join authorized
    server-side (membership / OperatorAssignment / ticket-token credential).
  - Room names embed tenant: `org:<orgId>`, `event:<orgId>:<eventId>`,
    `counter:<orgId>:<counterId>`, `ticket:<ticketId>`.
- **Reason:** single resolution path shared by REST and sockets; orgId in room
  names makes cross-tenant broadcast structurally impossible and
  mis-authorization detectable.
- **Trade-offs:** membership lookup per request (mitigate later with short-TTL
  cache + invalidation); room names slightly longer.
- **Consequences:** UNQU-204/206 implement middleware per this; UNQU-602/603
  implement socket auth/rooms per this; UNQU-907 tests both.
- **Implementation notes (UNQU-205, 2026-12-07):** REST resolution implemented
  as designed — `middleware/tenantContext.ts` reads the `:orgId` route param
  (authoritative), rejects conflicting `x-organization-id`/query/body hints
  with `400 TENANT_MISMATCH`, requires an `active` membership + `active` org,
  and attaches `req.tenant = { userId, organizationId, role }`. Denial is a
  uniform `404 ORGANIZATION_NOT_FOUND` for missing org or ineligible
  membership (non-enumerating); `403 ORGANIZATION_SUSPENDED` for members of
  suspended orgs. Role→permission groundwork in `lib/permissions.ts` +
  `requirePermission` (`middleware/authorize.ts`), default-deny. Parent-
  resource resolution (`eventId`→org) remains for UNQU-206; socket portion
  unchanged (still PROPOSED pending UNQU-602/603).
- **Related tasks:** UNQU-201, 204, 206, 602, 603, 907; SYSTEM_ARCHITECTURE.md §4,
  SECURITY_GUIDELINES.md §3.

## ADR-008 — MongoDB Transactions for Tenant-Bootstrap & Admin Operations

- **Date:** 2026-12-06
- **Status:** ACCEPTED (implemented + verified in UNQU-203)
- **Context:** Organization bootstrap must atomically create org + initial
  admin membership; last-admin invariants must survive concurrent admin ops.
  ADR-004 deferred transactions "until a multi-doc atomicity gap is proven" —
  UNQU-203 proved one: org+membership creation and last-admin checks span
  multiple documents.
- **Decision:**
  - `createOrganizationWithAdmin`, `changeMembershipRole`, `revokeMembership`,
    `inviteMember` run inside `session.withTransaction`. **No non-atomic
    fallback** — failure fails the operation.
  - Last-admin protection: inside the txn, `$inc` the org's `adminOpsVersion`
    (write-conflict serialization) then count other active ORG_ADMINs; <1 →
    `LAST_ADMIN` abort.
  - Deployment implication: MongoDB **must be a replica set** (or sharded).
    Standalone mongod cannot run transactions — dev environments need
    `mongod --replSet` + `rs.initiate()`; Atlas/managed Mongo qualifies.
  - Test infra: `mongodb-memory-server` single-node replica set for all
    DB-backed tests (`tests/helpers/db.ts`).
- **Reason:** correctness of tenant bootstrap and admin invariants is a
  security property; partial writes or check-then-act races are unacceptable.
- **Trade-offs:** replica-set requirement adds deployment constraint; slightly
  higher write latency on admin ops (rare operations — acceptable).
- **Consequences:** UNQU-204+ services that mutate multiple docs should prefer
  transactions where atomicity matters; UNQU-1002 deployment must provision
  replica set; test suite depends on `mongodb-memory-server` binary download.
- **Related tasks:** UNQU-203, 204, 205, 206, 411, 1002; DATABASE_SCHEMA.md §2,
  SYSTEM_ARCHITECTURE.md §4.4, TESTING_STRATEGY.md §1.

## ADR-009 — Access-Token Design, Invalidation & Auth Rate Limiting

- **Date:** 2026-12-07
- **Status:** ACCEPTED (implemented + verified in UNQU-204)
- **Context:** UNQU-204 needs signed access tokens, a revocation story for
  suspension/deletion/password changes, and abuse protection on auth endpoints.
- **Decision:**
  - **Transport:** `Authorization: Bearer` JWT (chosen over cookies: simpler for
    the future Socket.IO handshake auth in UNQU-602; no CSRF surface).
  - **Algorithm/claims:** HS256 only (symmetric — single service, no key
    distribution needed). Claims: `sub` (userId), `iss` (`JWT_ISSUER`),
    `aud` (`JWT_AUDIENCE`), `iat`, `exp` (`JWT_EXPIRES_IN`, default 15m),
    `jti` (randomUUID), `av` (user `authVersion`). Verification pins
    algorithm/issuer/audience — alg-confusion and `none` tokens rejected.
  - **No org claims:** tokens carry identity only; org roles/membership are
    resolved per request in UNQU-205 — a JWT is never authorization.
  - **Invalidation:** `users.authVersion` integer (default 0) snapshotted into
    `av`; `requireAuth` loads the User every request and rejects on missing
    user, `status !== 'active'`, or `av` mismatch. Chosen over alternatives:
    (a) *claims-only* — rejected: suspension would not propagate; (b)
    *passwordChangedAt timestamp vs iat* — works but conflates "any credential
    change" with a counter that also covers compromise response and is simpler
    to reason about/test; (c) *token blacklist/denylist* — rejected as
    premature: adds a collection + lookup for marginal benefit at 15-min token
    lifetime. `authVersion` gives immediate global revocation for
    password change/reset/compromise with one `$inc`.
  - **Logout:** client discards the token; stateless JWTs are not revoked.
    Documented honestly — no immediate logout invalidation exists.
  - **Rate limiting:** `express-rate-limit`, in-memory, per IP, separate
    limiters for login (`RATE_LIMIT_LOGIN_MAX`, default 10) and register
    (`RATE_LIMIT_REGISTER_MAX`, default 30) per `RATE_LIMIT_WINDOW_MS`
    (default 15 min). 429 returns the standard error envelope.
    **Limitation:** limits are per application instance — multi-instance
    deployments need a shared store (e.g. Redis) for global enforcement;
    deferred until deployment topology requires it (no Redis in stack).
  - **Registration flow:** `POST /auth/register` creates a global User;
    optional `organization {name, slug}` bootstraps org + ORG_ADMIN membership
    in the SAME transaction via `createOrganizationWithAdminInSession`
    (refactored out of `createOrganizationWithAdmin` — no second bootstrap
    implementation). Matches PRODUCT_REQUIREMENTS journey and API docs.
- **Reason:** minimal mechanism satisfying immediate suspension, future
  password-change invalidation, and secret-rotation semantics without new
  infrastructure.
- **Trade-offs:** per-request User lookup on protected routes (one indexed
  `_id` read — accepted for correctness; caching deferred); in-memory rate
  limits don't coordinate across instances; no refresh tokens means clients
  re-login every ~15 min (acceptable for operator/admin UX; revisit if
  customer-facing sessions need longer).
- **Consequences:** UNQU-205 consumes `req.user` (global identity) and adds
  tenant resolution; password-change/reset endpoints MUST `$inc authVersion`;
  UNQU-602 socket auth reuses `verifyAccessToken` + same live-user checks;
  UNQU-1002 deployment notes must cover rate-limit store if scaled out.
- **Related tasks:** UNQU-204, 205, 206, 602, 908, 1002; SECURITY_GUIDELINES.md
  §1/§5/§7, API_DOCUMENTATION.md §2.

## ADR-010 — Member Management Surface & Membership Ownership Immutability

- **Date:** 2026-12-07
- **Status:** ACCEPTED (implemented + verified in UNQU-206)
- **Context:** UNQU-206 requires API-level tenant-isolation evidence, but the
  only org-owned collection (`memberships`) had no route surface. Parent-
  resource authorization needed a real child resource to verify.
- **Decision:**
  - Expose minimal member endpoints under
    `/organizations/:orgId/members[/:userId]` (GET list/single → `member:read`;
    POST invite, PATCH role, DELETE revoke → `member:manage`). OPERATOR holds
    neither permission — member data is admin-only for now.
  - All member operations derive scope from `req.tenant`; child lookups carry
    `{ organizationId, userId }` — cross-tenant IDs → uniform 404.
  - Writes delegate to the existing transactional UNQU-203 services
    (`inviteMember`/`changeMembershipRole`/`revokeMembership`) — actor is
    re-verified as active ORG_ADMIN inside the transaction; last-admin
    invariant unchanged. No parallel authz path introduced.
  - `memberships.userId` and `memberships.organizationId` are now
    schema-`immutable` — a membership can never be reparented, closing the
    ownership-reassignment gap found in audit.
- **Reason:** the smallest surface that makes tenant isolation on org-owned
  documents real and testable, reusing verified services rather than new logic.
- **Trade-offs:** member list exposes user name/email to ORG_ADMINs (accepted —
  admins manage members); no pagination yet (member counts are small; add when
  needed); no member self-service "accept invite" flow (activation semantics
  deferred — `invited` currently denies access until an explicit activate op,
  which does not exist yet — see Known Issues).
- **Consequences:** UNQU-207 extends the permission matrix per resource;
  future modules (events/workflows/counters/tickets) must follow the same
  pattern — server-set `organizationId`, scoped child lookups, immutable
  ownership refs, transactional multi-doc writes (DATABASE_SCHEMA §5 contract).
- **Related tasks:** UNQU-205, 206, 207, 906; DATABASE_SCHEMA.md §5,
  SYSTEM_ARCHITECTURE.md §4.1, SECURITY_GUIDELINES.md §3.2.

---

*Template for future ADRs: ID, Date, Status (PROPOSED/ACCEPTED/REJECTED/SUPERSEDED),
Context, Problem, Options, Selected, Reason, Trade-offs, Consequences, Related tasks.*

## ADR-011 — Staff Token Storage & Operator Session Lifecycle

- **Status:** ACCEPTED (2026-12-10, UNQU-711)
- **Context:** the operator console (first staff UI) needs the staff JWT for
  REST calls and Socket.IO handshake auth. ADR-009 fixed Bearer-JWT +
  `authVersion` invalidation but left client storage open. No refresh-token
  infrastructure exists; access tokens expire in 15 minutes.
- **Decision:** store the access token in `sessionStorage` (tab-scoped,
  cleared on close) under `unqu.staff.accessToken`; the selected org id under
  `unqu.staff.orgId`. `apiRequest` attaches `Authorization: Bearer` whenever a
  token is present; the socket uses the same token via `auth.token`.
  On any 401 from `/auth/me` at bootstrap the token is cleared and the user
  is returned to `/login` with a session-expired notice.
- **Reason:** sessionStorage limits credential persistence vs localStorage;
  one credential shared by REST + socket keeps a single lifecycle; the
  15-minute expiry + `authVersion` revocation bound the XSS-exfiltration
  window. HttpOnly-cookie + refresh tokens remain the documented future
  hardening path (ADR-009 trade-offs).
- **Trade-offs:** a tab close forces re-login mid-shift (accepted — operators
  re-authenticate quickly); XSS can still read sessionStorage (mitigated by
  short expiry; CSP/escape discipline unchanged).
- **Consequences:** logout clears token + org selection; protected routes
  (`/operator*`) redirect anonymous users to `/login`; customer pages are
  unaffected (they use `lookupToken`, never the staff JWT).
- **Related tasks:** UNQU-711, UNQU-009/ADR-009.
