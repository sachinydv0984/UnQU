# API_DOCUMENTATION.md — UnQU

> **Status (2026-12-07):** Health + auth endpoints, org endpoints, and member
> management endpoints (UNQU-205/206) are implemented. Everything else
> remains **PROPOSED**. Envelope conventions are real — see §1.

---

## 1. Conventions

- Base path: `/api/v1` (versioned from day one).
- Auth: `Authorization: Bearer <JWT>` on all non-public routes (Phase 2).
- Tenant scope: resolved server-side from the authenticated user's memberships —
  clients never assert organizationId as authority.
- Request/response: JSON; backend validation via Zod (`middleware/validate.ts`).
- Envelope — **implemented** in `server/src/lib/apiResponse.ts`:

```jsonc
// success
{ "success": true, "data": { ... }, "meta"?: { ... } }
// error
{ "success": false, "error": { "code": "TICKET_NOT_FOUND", "message": "...", "details"?: ... } }
```

- Error codes: SCREAMING_SNAKE, stable, documented per endpoint.
- Implemented codes so far: `NOT_FOUND` (404), `VALIDATION_ERROR` (400),
  `BAD_REQUEST` (400), `RATE_LIMITED` (429), `UNAUTHENTICATED` (401),
  `INVALID_CREDENTIALS` (401), `EMAIL_TAKEN` (409), `INTERNAL_ERROR` (500),
  plus any `HttpError` code thrown by services (`ORGANIZATION_SLUG_TAKEN`,
  `MEMBERSHIP_EXISTS`, `LAST_ADMIN`, `USER_NOT_FOUND`, …). Proposed catalog
  in §5 remains valid for future endpoints.
- Pagination: cursor or `?page=&limit=` on list endpoints — decide per endpoint.
- Idempotency: `Idempotency-Key` header on mutation endpoints where retries are
  expected (UNQU-412).

## 2. Implemented Endpoints

### GET `/api/v1/health`

- **Auth:** public.
- **Purpose:** Liveness/readiness probe. Returns server status, uptime (seconds),
  and MongoDB connection state.
- **Success 200:**

```json
{ "success": true, "data": { "status": "ok", "uptime": 12, "db": "connected" } }
```

`db` is `"connected"` only when Mongoose `readyState === 1`; otherwise
`"disconnected"`. The endpoint responds even when MongoDB is unreachable —
it is a **liveness** probe.

### GET `/api/v1/health/ready` — IMPLEMENTED (UNQU-1001)

- **Auth:** public.
- **Purpose:** **Readiness** probe for load balancers/orchestrators.
- **Success 200:** `{ "success": true, "data": { "status": "ready", "db": "connected" } }`
- **Error 503:** `{ "success": false, "error": { "code": "SERVICE_UNAVAILABLE", "message": "Database not ready", "details": { "db": "disconnected" } } }` — returned whenever MongoDB `readyState !== 1`, so a DB-less instance never reports ready.

- **Errors:** none specific; falls through to standard envelope (`NOT_FOUND` for
  other paths, `INTERNAL_ERROR` for unexpected failures).

### POST `/api/v1/auth/register` — IMPLEMENTED (UNQU-204)

- **Auth:** public. Rate-limited (`RATE_LIMIT_REGISTER_MAX` per window per IP).
- **Purpose:** Create a global user account; optionally bootstrap an
  organization with the user as initial `ORG_ADMIN` — all in one transaction.
- **Request body** (strict — unknown keys rejected, so clients cannot set
  `status`, roles, or org ownership):

```jsonc
{
  "name": "Ada Lovelace",        // required, 1–100 chars
  "email": "Ada@Example.com",    // required, normalized to lowercase
  "password": "min-8-chars",     // required, 8–128 chars; scrypt-hashed server-side
  "organization": {              // optional
    "name": "Acme",              // required if organization present
    "slug": "acme"               // lowercase slug pattern; reserved slugs rejected
  }
}
```

- **Success 201:**

```json
{ "success": true, "data": {
    "user": { "id": "...", "name": "...", "email": "...", "status": "active", "createdAt": "..." },
    "organization": { "id": "...", "name": "...", "slug": "...", "status": "active" },  // only when requested
    "membership":  { "id": "...", "role": "ORG_ADMIN", "status": "active" }             // only when requested
} }
```

- **Errors:** `400 VALIDATION_ERROR` (bad/missing fields, mass-assignment),
  `409 EMAIL_TAKEN` (duplicate normalized email), `409 ORGANIZATION_SLUG_TAKEN`,
  `429 RATE_LIMITED`.

### POST `/api/v1/auth/login` — IMPLEMENTED (UNQU-204)

- **Auth:** public. Rate-limited more strictly (`RATE_LIMIT_LOGIN_MAX`).
- **Purpose:** Verify credentials, issue a signed JWT access token.
- **Request body:** `{ "email": "...", "password": "..." }` (strict schema).
- **Success 200:**

```json
{ "success": true, "data": {
    "user": { "id": "...", "name": "...", "email": "...", "status": "active" },
    "accessToken": "<JWT>"
} }
```

- **Errors:** `400 VALIDATION_ERROR`, `401 INVALID_CREDENTIALS` — identical
  body for unknown email, wrong password, and suspended accounts (no account
  enumeration; reason logged server-side only), `429 RATE_LIMITED`.
- **Token:** HS256 JWT; claims `sub` (userId), `iss`, `aud`, `iat`, `exp`,
  `jti`, `av` (user `authVersion`). Lifetime `JWT_EXPIRES_IN` (default `15m`).
  No org roles or permissions are embedded — see SECURITY_GUIDELINES §1.

### GET `/api/v1/auth/me` — IMPLEMENTED (UNQU-204, extended UNQU-711)

- **Auth:** `Authorization: Bearer <accessToken>` required.
- **Purpose:** Returns the authenticated global identity **plus the caller's
  org memberships** (`active` + `invited`, `removed` excluded) — org
  discovery for staff clients after login.
- **Success 200:** `{ "success": true, "data": { "user": { "id", "name", "email", "status" }, "memberships": [ { "organizationId", "organizationName", "organizationSlug", "organizationStatus", "role", "status" } ] } }`
- **Errors:** `401 UNAUTHENTICATED` (missing/malformed header, invalid/expired
  token, suspended or deleted user, `authVersion` mismatch).

### POST `/api/v1/auth/refresh` / `/auth/logout` — PROPOSED

- Refresh tokens and stateful logout are **not implemented**. Access tokens
  are stateless JWTs: "logout" is client-side token discard; a stolen token
  remains valid until `exp` (≤15 min default) unless `authVersion` is bumped.
  Revisit if a revocation requirement emerges (see DECISIONS.md ADR-009).

### GET `/api/v1/organizations/:orgId` — IMPLEMENTED (UNQU-205)

- **Auth:** `Bearer` token + active membership in `:orgId` (`org:read`).
- **Tenant rules:** `:orgId` is the authoritative target. Conflicting
  `x-organization-id` header or `?organizationId=` query → `400 TENANT_MISMATCH`.
  Nonexistent org or no active membership (incl. `invited`/`removed`) →
  `404 ORGANIZATION_NOT_FOUND` (non-enumerating). Suspended org → `403 ORGANIZATION_SUSPENDED`.
- **Success 200:** `{ "organization": { "id", "name", "slug", "status", "createdAt" } }`
- **Errors:** `400 VALIDATION_ERROR`/`TENANT_MISMATCH`, `401 UNAUTHENTICATED`,
  `403 ORGANIZATION_SUSPENDED`/`FORBIDDEN`, `404 ORGANIZATION_NOT_FOUND`.

### PATCH `/api/v1/organizations/:orgId` — IMPLEMENTED (UNQU-205)

- **Auth:** `Bearer` + active `ORG_ADMIN` membership (`org:manage`). OPERATOR → `403 FORBIDDEN`.
- **Body** (strict): `{ "name"?: string, "settings"?: object }` — at least one
  required. `slug`, `status`, `role`, `organizationId` are rejected (immutable
  slug enforced again at model level).
- **Success 200:** updated organization view (same shape as GET).
- **Errors:** same set as GET plus `400 VALIDATION_ERROR`.

### Member endpoints — IMPLEMENTED (UNQU-206)

All under `/api/v1/organizations/:orgId/members`, same tenant rules as the
org routes (`:orgId` authoritative; conflicts → `400 TENANT_MISMATCH`;
non-member/ineligible → `404`; suspended org → `403`). Child memberships are
always resolved inside the verified org — cross-tenant `:userId` → `404`.

| Method | Route | Permission | Purpose |
|---|---|---|---|
| GET | `/members` | `member:read` (ORG_ADMIN) | List org memberships (user populated: id/name/email) |
| GET | `/members/:userId` | `member:read` | Single membership |
| POST | `/members` | `member:manage` | Invite/reinvite `{ "userId", "role"? }` → 201 new / 200 existing |
| POST | `/members/accept` | caller's own invite | **IMPLEMENTED (UNQU-711)** Self-accept: invited→active for the authenticated caller only; NO tenantContext (invited ≠ active); other users'/orgs' invites → uniform 404; suspended org → 404; idempotent |
| PATCH | `/members/:userId` | `member:manage` | `{ "role": "ORG_ADMIN" \| "OPERATOR" }` |
| DELETE | `/members/:userId` | `member:manage` | Revoke (status → `removed`) |

- Role/status writes delegate to the transactional UNQU-203 services:
  actor re-verified as active ORG_ADMIN; last-admin removal/demotion →
  `409 LAST_ADMIN`; suspended org → `403 ORGANIZATION_SUSPENDED`;
  unknown target user → `404 USER_NOT_FOUND`; unknown membership →
  `404 MEMBERSHIP_NOT_FOUND`.
- OPERATOR role lacks `member:*` permissions → `403 FORBIDDEN`.

### Event endpoints — IMPLEMENTED (UNQU-302)

Two route families:

**Org-scoped** (tenant via `:orgId`, same rules as member routes):

| Method | Route | Permission | Purpose |
|---|---|---|---|
| GET | `/api/v1/organizations/:orgId/events` | `event:read` | List org events; optional `?status=draft\|active\|archived` |
| POST | `/api/v1/organizations/:orgId/events` | `event:manage` | Create event → 201 |

**Parent-resolved** (`:eventId` → owning org → membership verified; missing
event and cross-tenant event both → `404 EVENT_NOT_FOUND`):

| Method | Route | Permission | Purpose |
|---|---|---|---|
| GET | `/api/v1/events/:eventId` | `event:read` | Single event |
| PATCH | `/api/v1/events/:eventId` | `event:manage` | Update name/description/tokenPrefix/activeFrom/activeUntil/settings |
| POST | `/api/v1/events/:eventId/activate` | `event:manage` | `draft → active` (idempotent) |
| POST | `/api/v1/events/:eventId/archive` | `event:manage` | `active → archived` (idempotent) |

- Create body: `{ "name" (req), "description"?, "tokenPrefix"?, "activeFrom"?,
  "activeUntil"?, "settings"? }` — strict; `organizationId`/`status` rejected.
  `tokenPrefix` defaults from org `settings.tokenPrefix`, else `EVT`;
  normalized to uppercase `[A-Z0-9]{2,8}`.
- `activeFrom` must precede `activeUntil` when both given → `400`.
- PATCH cannot change `status` (lifecycle endpoints only) or `organizationId`
  (schema-immutable).
- Invalid transitions → `409 EVENT_INVALID_TRANSITION`; unknown/cross-tenant
  event → `404 EVENT_NOT_FOUND`; org hints still conflict-checked →
  `400 TENANT_MISMATCH`.
- OPERATOR lacks `event:*` → `403 FORBIDDEN` on all event routes.

### Workflow endpoints — IMPLEMENTED (UNQU-303)

**Event-nested** (tenant via `:eventId`, same rules as event item routes):

| Method | Route | Permission | Purpose |
|---|---|---|---|
| GET | `/api/v1/events/:eventId/workflows` | `workflow:read` | List event workflows; optional `?status=draft\|active\|archived` |
| POST | `/api/v1/events/:eventId/workflows` | `workflow:manage` | Create workflow + initial DRAFT v1 version atomically → 201 |

**Parent-resolved** (`:workflowId` → owning org → membership; missing and
cross-tenant → identical `404 WORKFLOW_NOT_FOUND`):

| Method | Route | Permission | Purpose |
|---|---|---|---|
| GET | `/api/v1/workflows/:workflowId` | `workflow:read` | Single workflow |
| PATCH | `/api/v1/workflows/:workflowId` | `workflow:manage` | Update `name` only (strict; `status`/ownership rejected → 400) |
| POST | `/api/v1/workflows/:workflowId/activate` | `workflow:manage` | `draft → active` (idempotent) |
| POST | `/api/v1/workflows/:workflowId/archive` | `workflow:manage` | `active → archived` (idempotent) |

- Create body: `{ "name" }` strict. Workflow + `WorkflowVersion` v1
  (`DRAFT`, `steps:[]`) created in one transaction — never orphaned.
- Lifecycle: `draft→active→archived` only; archived is terminal (PATCH →
  `409 WORKFLOW_ARCHIVED`, activate → `409 WORKFLOW_INVALID_TRANSITION`).
- **A-13:** at most one ACTIVE workflow per event — partial unique index +
  status-guarded transition; second activation → `409 ACTIVE_WORKFLOW_EXISTS`;
  concurrent activations verified: exactly one 200, one 409, one ACTIVE.
  Archiving frees the slot. No auto-deactivation.
- Version status (`DRAFT|PUBLISHED|ARCHIVED`) is independent; publish,
  `activeVersionId`, step editing → UNQU-304/311/312.
- OPERATOR lacks `workflow:*` → `403 FORBIDDEN`.

## 3. Proposed Endpoints

All routes below are PROPOSED. `Auth` column: `public` | `user` | `org:ROLE`.

### 3.1 Auth (remaining — UNQU-204 done for register/login/me)

| Method | Route | Auth | Purpose |
|---|---|---|---|
| ~~POST~~ | ~~`/auth/register`~~ | — | **IMPLEMENTED** — see §2 |
| ~~POST~~ | ~~`/auth/login`~~ | — | **IMPLEMENTED** — see §2 |
| ~~GET~~ | ~~`/auth/me`~~ | — | **IMPLEMENTED** — see §2 |
| POST | `/auth/refresh` | refresh-token | Rotate tokens (if adopted) |
| POST | `/auth/logout` | user | Invalidate session (if stateful denylist adopted) |
| GET | `/auth/me` (extended) | user | + memberships/roles — UNQU-205 scope |

### 3.2 Organizations & Users (UNQU-201/202/205)

| Method | Route | Auth | Purpose |
|---|---|---|---|
| ~~GET~~ | ~~`/organizations/:orgId`~~ | — | **IMPLEMENTED** — see §2 (org:read) |
| ~~PATCH~~ | ~~`/organizations/:orgId`~~ | — | **IMPLEMENTED** — see §2 (org:manage) |
| ~~GET/POST~~ | ~~`/organizations/:orgId/members`~~ | — | **IMPLEMENTED** — see §2 (member:read/manage) |
| ~~GET/PATCH/DELETE~~ | ~~`/organizations/:orgId/members/:userId`~~ | — | **IMPLEMENTED** — see §2 |
| POST | `/organizations` | public/super | Create organization (bootstrap path TBD with ADR-001) |
| GET | `/organizations/:id` | org member | Org details — superseded by implemented `:orgId` route |

### 3.3 Events (UNQU-302)

| Method | Route | Auth | Purpose |
|---|---|---|---|
| GET | `/events` | org member | List org events |
| POST | `/events` | org:ORG_ADMIN | Create event |
| GET/PATCH | `/events/:id` | org member / ORG_ADMIN | Read / update |
| POST | `/events/:id/archive` | org:ORG_ADMIN | Archive |

### 3.4 Workflows & Versions (UNQU-303–313)

| Method | Route | Auth | Purpose |
|---|---|---|---|
| GET/POST | `/events/:eventId/workflows` | member / ORG_ADMIN | List / create workflow |
| GET | `/workflows/:id` | member | **IMPLEMENTED (UNQU-712)** `{workflow, versions[]}` — workflowView + all WorkflowVersions (full versionView incl. embedded steps) sorted by versionNumber; read-only, no mutation |
| POST | `/workflows/:id/versions` | ORG_ADMIN | Create draft version (copy of active or blank) |
| GET | `/workflowversions/:id` | member | ~~Read version + embedded steps~~ — **NOT IMPLEMENTED**; version data is embedded in `GET /workflows/:id` response instead (UNQU-712) |
| POST | `/workflowversions/:id/steps` | ORG_ADMIN (DRAFT only) | **IMPLEMENTED (UNQU-304)** Add step `{key,name,estimatedDurationSec,enabled?,counterIds?}` → 201 full version; `counterIds` must reference existing counters of the workflow's event (UNQU-309) else 400 `INVALID_COUNTER_REFERENCE`; atomic dup-key guard + position=max+1; errors 400/401/403/404 `VERSION_NOT_FOUND`/409 `VERSION_NOT_DRAFT`/`STEP_KEY_TAKEN` |
| PATCH | `/workflowversions/:id/steps/:stepKey` | ORG_ADMIN (DRAFT only) | **IMPLEMENTED (UNQU-305)** Update `{name?,estimatedDurationSec?,enabled?,counterIds?}` → 200 full version; `counterIds` same UNQU-309 validation; key/position immutable; atomic positional update; errors 400/401/403/404 `VERSION_NOT_FOUND`/`STEP_NOT_FOUND`/409 `VERSION_NOT_DRAFT`/`VERSION_UPDATE_CONFLICT` |
| DELETE | `/workflowversions/:id/steps/:stepKey` | ORG_ADMIN (DRAFT only) | **IMPLEMENTED (UNQU-306)** Remove step by key → 200 full version; positions of survivors preserved (gaps); repeat → 404 `STEP_NOT_FOUND`; same error contract as PATCH |
| PUT | `/workflowversions/:id/steps/order` | ORG_ADMIN (DRAFT only) | **IMPLEMENTED (UNQU-307)** Reorder `{orderedKeys[]}` exact permutation → 200 full version; positions compacted 0..n-1; stale set → 409 `STEP_SET_MISMATCH`; dup keys → 400 |
| POST | `/workflowversions/:id/publish` | ORG_ADMIN (DRAFT only) | **IMPLEMENTED (UNQU-311)** BR-WF-02 validation + publish → 200 full version; txn sets status=PUBLISHED + `workflow.activeVersionId`; errors 400 `WORKFLOW_VALIDATION_FAILED` (≥1 enabled step, all durations>0, unique keys, ordered positions), 401/403/404 `VERSION_NOT_FOUND`/409 `VERSION_NOT_DRAFT`/`VERSION_UPDATE_CONFLICT`; counter-ref check deferred (UNQU-501) |
| POST | `/workflows/:id/versions` | ORG_ADMIN | **IMPLEMENTED (UNQU-312)** Clone → new DRAFT version `{sourceVersionId?}` → 201 version; source = explicit → activeVersionId → latest DRAFT → blank; versionNumber auto-increment; errors 400/401/403/404 `WORKFLOW_NOT_FOUND`/`VERSION_NOT_FOUND`/409 `DUPLICATE_KEY` |
| POST | `/workflows/:id/activate` | ORG_ADMIN | **IMPLEMENTED (UNQU-303 + UNQU-312)** No body → draft→active workflow; `{versionId}` → re-point `activeVersionId` to PUBLISHED version (activate/rollback); errors 404 `VERSION_NOT_FOUND`, 409 `VERSION_NOT_PUBLISHED`/`WORKFLOW_ARCHIVED`/`WORKFLOW_INVALID_TRANSITION`/`ACTIVE_WORKFLOW_EXISTS` |
| POST | `/workflowversions/:id/publish` | ORG_ADMIN | Validate + publish → becomes active |
| POST | `/workflowversions/:id/archive` | ORG_ADMIN | Retire version |
| POST | `/workflowversions/:id/activate` | ORG_ADMIN | Re-activate prior version (rollback) |

Step mutations may be sub-routes (`.../steps`, `.../steps/:key/reorder`) or whole-document PATCH — decide in UNQU-304–307; document final shape here when implemented.

### 3.5 Counters & Operators (UNQU-501–507)

| Method | Route | Auth | Purpose |
|---|---|---|---|
| GET/POST | `/events/:eventId/counters` | member / ORG_ADMIN | List / create counters |
| PATCH | `/counters/:id` | ORG_ADMIN | Update name/status/step assignments |
| GET/POST | `/counters/:id/assignments` | ORG_ADMIN | Operator assignments |
| DELETE | `/counterassignments/:id` | ORG_ADMIN | Revoke |
| GET | `/operators/me/counters` | operator | My assigned counters |

### 3.6 Queue / Tickets (UNQU-402–414)

| Method | Route | Auth | Purpose |
|---|---|---|---|
| POST | `/api/v1/events/:eventId/tickets` | `queue:operate` (staff; **public issuance IMPLEMENTED UNQU-705** at `/api/v1/public/events/:eventId/tickets` — returns `lookupToken`+`trackingUrl`) | **IMPLEMENTED (UNQU-402)** Issue ticket `{customerRef?, idempotencyKey?}` → 201 `{ticket}` (`token=<PREFIX>-<SEQ>`, `status=WAITING`, `currentStepKey`=first enabled, immutable `workflowVersionId` pin); guards: 400 validation, 401/403/404 `EVENT_NOT_FOUND`, 409 `EVENT_NOT_ACTIVE`/`NO_ACTIVE_WORKFLOW`/`NO_ACTIVE_VERSION`/`NO_ENABLED_STEPS`/`DUPLICATE_KEY`; **idempotent (UNQU-412)**: body `idempotencyKey` → replay same ticket / `409 IDEMPOTENCY_CONFLICT` |
| GET | `/tickets/:id` | owner/operator/admin | Ticket detail + position |
| POST | `/api/v1/public/events/:eventId/tickets` | **public** (rate-limited) | **IMPLEMENTED (UNQU-705)** Anonymous issuance `{customerRef?,idempotencyKey?}` → 201 `{ticket(public DTO), lookupToken, trackingUrl}`; guards: 404 EVENT_NOT_FOUND (bad event/inactive org), 409 EVENT_NOT_ACTIVE/NO_ACTIVE_*/IDEMPOTENCY_CONFLICT; ProcessLog actorType=CUSTOMER |
| GET | `/api/v1/public/tickets/lookup?token=&event=` | **public** (rate-limited) | **IMPLEMENTED (UNQU-705)** Customer lookup by `lookupToken` (NOT display token) → `{ticket}` public DTO `{token,status,currentStepKey,timestamps,event.name}`; uniform 404 invalid/expired/wrong-event; `event` param optional cross-check. **UNQU-702**: response `ticket.queue = {position, waitingInStep}` — 1-based FIFO rank among WAITING tickets of same event+step by (stepEnteredAt,sequence) [UNQU-404 semantics]; `position:null` unless status=WAITING; derived via indexed countDocuments (FIFO compound index), non-atomic ordinary read. **UNQU-704**: `queue.estimatedWaitSeconds` — `ceil(ahead/capacity) × pinned-step estimatedDurationSec`; capacity = active counters passing BOTH eligibility sides (Counter.stepKeys + pinned step.counterIds); null when non-WAITING, capacity=0, or no positive duration |
| GET | `/api/v1/events/:eventId/queue` | `queue:read` | **IMPLEMENTED (UNQU-404)** Queue snapshot → `{queue:[{stepKey, waiting:[…positions…]}]}` — WAITING tickets only, FIFO `(stepEnteredAt,sequence)` rank per step; empty → `[]`; errors 400/401/403/404 `EVENT_NOT_FOUND` |
| GET | `/api/v1/events/:eventId/counters` | `counter:read` | **IMPLEMENTED (UNQU-502)** List event counters → `{counters[]}` sorted by code incl. derived `availability: idle|busy` (UNQU-506); tenant via eventTenant |
| POST | `/api/v1/events/:eventId/counters` | `counter:manage` | **IMPLEMENTED (UNQU-502)** Create `{name, code, stepKeys?, status?}` → 201 `{counter}`; org+event derived server-side (ownership fields rejected 400); dup code → 409 `COUNTER_CODE_TAKEN` |
| GET | `/api/v1/counters/:counterId` | `counter:read` | **IMPLEMENTED (UNQU-502)** Single counter → `{counter}` incl. `availability` (UNQU-506); uniform 404 cross-tenant |
| PATCH | `/api/v1/counters/:counterId` | `counter:manage` | **IMPLEMENTED (UNQU-502)** Mutable fields only `{name?, code?, stepKeys?, status?}` (active⇄disabled); ownership fields rejected 400; dup code → 409 `COUNTER_CODE_TAKEN`; no DELETE — lifecycle via status (published versions/tickets/logs must survive) |
| GET | `/api/v1/counters/:counterId/assignments` | `assignment:manage` | **IMPLEMENTED (UNQU-712)** List counter's operator assignments (all statuses, newest first) → `{assignments[]}` with populated `user {id,name,email}`; admin-only; uniform 404 cross-tenant |
| POST | `/api/v1/counters/:counterId/assignments` | `assignment:manage` | **IMPLEMENTED (UNQU-505)** Grant `{userId}` → 201 `{assignment}`; BR-CO-01: target needs ACTIVE membership in org → else 404 `OPERATOR_NOT_FOUND`; counter tenant-scoped → 404; duplicate active → 409 `ASSIGNMENT_EXISTS`; re-grant after revoke reactivates same doc; ProcessLog `counter.assign` in txn |
| DELETE | `/api/v1/counters/:counterId/assignments/:userId` | `assignment:manage` | **IMPLEMENTED (UNQU-505)** Revoke → `{assignment}` status=removed (immediate, history retained); missing → 404 `ASSIGNMENT_NOT_FOUND`; ProcessLog `counter.revoke` |
| GET | `/api/v1/organizations/:orgId/my/counters` | `queue:read` | **IMPLEMENTED (UNQU-505)** Operator's actively-assigned counters → `{counters[]}` (incl. disabled, status visible); REQ-CO-005 |
| GET | `/api/v1/counters/:counterId/current` | `queue:read` | **IMPLEMENTED (UNQU-711)** The ticket this counter currently claims → `{ticket}` or `{ticket: null}`; attribution = latest `ticket.called` ProcessLog counterId, status CALLED/SERVING only (same rule as UNQU-506/507); uniform 404 cross-tenant |
| POST | `/api/v1/counters/:counterId/call-next` | `queue:operate` | **IMPLEMENTED (UNQU-406)** Atomic FIFO claim → `{ticket(CALLED), counter}`; eligibility = step ∈ `counter.stepKeys` AND counter ∈ pinned-version step.`counterIds`; 409 `QUEUE_EMPTY`/`COUNTER_DISABLED`, 404 `COUNTER_NOT_FOUND`; operator↔counter assignment **ENFORCED UNQU-507** (OPERATOR→403 `COUNTER_NOT_ASSIGNED` w/o active assignment; ORG_ADMIN bypass) |
| POST | `/api/v1/tickets/:ticketId/recall` | `queue:operate` | **IMPLEMENTED (UNQU-407)** `CALLED→WAITING` → `{ticket}`; only CALLED source (`expectedFrom` guard, atomic) — other states → 409 `INVALID_TRANSITION`; re-enters at back of queue; errors 400/401/403/404 `TICKET_NOT_FOUND`; assignment check **ENFORCED UNQU-507** (calling-counter via `ticket.called` ProcessLog) |
| POST | `/tickets/:id/skip` | operator(assigned) | Skip ticket |
| POST | `/api/v1/tickets/:ticketId/complete` | `queue:operate` | **IMPLEMENTED (UNQU-409)** SERVING then next enabled step (WAITING) or DONE; next step = smallest position > current in pinned version (disabled skipped); errors 400/401/403/404/409 INVALID_TRANSITION/CURRENT_STEP_NOT_FOUND/PINNED_VERSION_MISSING; assignment check **ENFORCED UNQU-507** (calling-counter via `ticket.called` ProcessLog) |
| — | ticket ops + call-next | `Idempotency-Key` header (optional, UNQU-412) | **IMPLEMENTED** Same key+request → replays stored response (no second effect); same key+different payload → `409 IDEMPOTENCY_CONFLICT`; scope = `(org, operation, resource, key)`; covers `call-next`, `serve`, `recall`, `complete` |
| POST | `/api/v1/tickets/:ticketId/serve` | `queue:operate` | **IMPLEMENTED (UNQU-410)** `CALLED→SERVING` → `{ticket}` w/ `servingStartedAt`; only CALLED source → else 409 `INVALID_TRANSITION`; errors 400/401/403/404 `TICKET_NOT_FOUND`; assignment check **ENFORCED UNQU-507** (calling-counter via `ticket.called` ProcessLog) |
| GET | `/events/:eventId/tickets?status=` | member | History/queue queries |

### 3.7 Analytics (UNQU-801–806)

| Method | Route | Auth | Purpose |
|---|---|---|---|
| GET | `/events/:eventId/stats` | member | Live queue statistics |
| GET | `/events/:eventId/analytics/waiting|processing` | ORG_ADMIN | Aggregates |
| GET | `/events/:eventId/analytics/counters` | ORG_ADMIN | Counter performance |
| GET | `/events/:eventId/analytics/steps` | ORG_ADMIN | Per-step bottlenecks |
| GET | `/events/:eventId/report` | ORG_ADMIN | Exportable report |

## 4. Socket.IO Events (proposed — UNQU-601–607)

| Direction | Event | Payload | Room |
|---|---|---|---|
| client→server | `join` | `{ eventId }` / `{ ticketId }` | authorized join |
| server→client | `ticket:called` | ticket summary | event + counter rooms |
| server→client | `ticket:updated` | ticket summary | event + ticket room |
| server→client | `queue:updated` | per-step counts/positions delta | event room |
| server→client | `counter:updated` | counter state | event room |

## 5. Error Response Catalog (proposed codes)

`UNAUTHENTICATED`, `FORBIDDEN`, `TENANT_MISMATCH`, `VALIDATION_FAILED`,
`EVENT_NOT_FOUND`, `WORKFLOW_NOT_PUBLISHED`, `NO_ACTIVE_WORKFLOW_VERSION`,
`TICKET_NOT_FOUND`, `INVALID_TRANSITION`, `COUNTER_NOT_ASSIGNED`,
`STEP_NOT_SERVED_BY_COUNTER`, `DUPLICATE_TOKEN`, `QUEUE_EMPTY`,
`WORKFLOW_VERSION_IMMUTABLE`, `INTERNAL_ERROR`.

*Final list frozen during UNQU-104/105 implementation.*


### Event ticket history (UNQU-413)

`GET /api/v1/events/:eventId/tickets` — `ticket:read` (ORG_ADMIN + OPERATOR); tenant via `eventTenant` parent resolution (cross-tenant → uniform 404).
- Query: `status` (exact TICKET_STATUSES enum), `cursor` (opaque base64), `limit` (1–100, default 20).
- Ordering: `issuedAt DESC, _id DESC` (newest first); cursor = last row's `{issuedAt,_id}` — stable under concurrent inserts.
- Response: `{tickets: ticketView[], nextCursor}` — staff DTO (no lookupToken); DONE/CANCELLED/SKIPPED are distinct explicit filters, never folded together.
- **Customer-level history: NOT implemented** — no customer identity exists (A-03/DS-07: token-as-credential, no Customer collection). lookupToken is per-ticket only and cannot enumerate a customer's tickets. Requires a customer-identity product decision first.

### ProcessLog config-change actions (UNQU-414 / A-17)

In addition to `ticket.*` transition logs, ProcessLog now records workflow config changes atomically with the state change:
- `workflow.publish` — DRAFT→PUBLISHED + `activeVersionId` set; metadata `{fromStatus,toStatus,versionNumber,previousActiveVersionId}`.
- `workflow.activate` — `activeVersionId` re-point (activate or rollback); metadata `{previousActiveVersionId,activatedVersionId,kind:'activate'|'rollback'}`.
Both carry `organizationId/eventId/workflowId/workflowVersionId`, USER actor, server `occurredAt`. Failed ops write nothing (same txn).

## Analytics (UNQU-801)

`analytics.service.ts` derives **actual processing time** per REQ-QM-010/REQ-AN-001:
serve-start (`ticket.serving` ProcessLog) → completion (`ticket.done`), ms.
- Only `DONE` tickets produce a value; others → `processingTimeMs: null` + `dataQuality`.
- `dataQuality`: `ok` | `incomplete` (missing serve/done log) | `anomaly` (defensive — negative ms unreachable on sorted logs).
- Last serve before first done wins (re-serve after recall doesn't inflate).
- Tenant-scoped (`tenantOrgFilter`); cross-tenant → uniform 404. Uses `(ticketId, occurredAt)` index.
- **UNQU-802** `getAverageWaitByStep(tenant,eventId)` — avg wait per step: wait episode = `toStatus:WAITING` log → `ticket.called` same stepKey; per-step `{sampleCount,avgWaitSeconds,min,max}` + `totalSamples`/`excludedAnomalies`; uncalled/cancelled-while-waiting excluded; tenant 404. **No HTTP endpoint yet** — UNQU-413/806 expose.
