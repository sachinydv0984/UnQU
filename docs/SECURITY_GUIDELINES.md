# SECURITY_GUIDELINES.md — UnQU

> **Status (2026-12-07):** Phase-1 controls that exist are noted inline
> (IMPLEMENTED). Authentication endpoints + JWT middleware are IMPLEMENTED
> (UNQU-204, see §1); RBAC/tenant enforcement remains Phase 2 (UNQU-205/206).
> Verify each control during UNQU-205/206/602/908 and record evidence.

---

## 1. Authentication (REQ-IA-001/002)

- Passwords hashed with **bcrypt (cost ≥12)** or **argon2id** — never plaintext, never reversible.
  **Implemented alternative (UNQU-202):** Node `crypto.scrypt` (N=16384, r=8,
  p=1, 16-byte random salt, `timingSafeEqual` verify) in
  `server/src/lib/password.ts` — memory-hard, zero-dependency; meets the same
  requirement. Format is self-describing (`scrypt$N$r$p$salt$key`) for future
  algorithm migration.
- JWT access tokens: **IMPLEMENTED (UNQU-204)** — Bearer transport,
  HS256 only, `iss`/`aud`/`exp`/`jti` validated, lifetime `JWT_EXPIRES_IN`
  (default 15m). Claims: `sub` (userId), `av` (user `authVersion`). No org
  roles/permissions are embedded — tenant rights are resolved from
  `memberships` per request (UNQU-205).
- **Token invalidation (IMPLEMENTED, UNQU-204):** `users.authVersion`
  (default 0) is copied into the `av` claim at login; `requireAuth` loads the
  User on every request and rejects when the account is missing,
  `status !== 'active'`, or `authVersion` no longer matches. Suspension and
  deletion therefore take effect on the next request — no claim-only trust.
  Future password change/reset must `$inc authVersion` (capability exists;
  endpoints not yet implemented). Signing-secret rotation invalidates all
  tokens inherently.
- **Logout:** stateless access tokens are NOT revoked on logout — the client
  discards the token; it remains valid until `exp` unless `authVersion` is
  bumped. No blacklist exists (deliberate, ADR-009).
- Refresh tokens: **not adopted** — short-lived access tokens only for now.
- Login/register rate-limited per IP via `express-rate-limit` (in-memory,
  per app instance — not distributed; see §5 and ADR-009). Generic error
  messages (no user enumeration): all credential failures return identical
  `401 INVALID_CREDENTIALS`; a dummy scrypt verify evens out timing for
  unknown emails. Reasons logged server-side only.
- Token contents: `sub` (userId) + `av` only — authoritative roles loaded
  from membership per request (UNQU-205).
- **Identity ≠ authorization (UNQU-201/202):** the User model is global and carries
  no org data. Organization access exists only via `memberships` rows; a valid
  JWT proves identity, never tenant rights.
- **Password-hash protection (IMPLEMENTED, UNQU-202):** `passwordHash` is
  `select:false` (excluded from default queries), stripped by `toJSON`/`toObject`
  transforms, never logged; opt-in reads require explicit `.select('+passwordHash')`
  (reserved for credential verification in UNQU-203/204).
- **Membership boundary (IMPLEMENTED, UNQU-203):** organization access exists
  only via `memberships` rows; `role` lives exclusively on Membership — never
  on User. Admin ops (`revokeMembership`, `changeMembershipRole`, `inviteMember`)
  require the actor to be an active `ORG_ADMIN` of an **active** organization,
  enforced inside the transaction (interim check until RBAC middleware lands).
- **Administrator protection (IMPLEMENTED, UNQU-203):** the last active
  `ORG_ADMIN` cannot be removed or demoted (`LAST_ADMIN`); concurrent attempts
  serialize via the `adminOpsVersion` write-conflict guard — tested.
- **Suspension behavior (IMPLEMENTED, UNQU-203/204):** `suspended` organizations
  fail admin operations with `ORGANIZATION_SUSPENDED`; tenant middleware must
  additionally deny all member access (UNQU-205/206). `removed` memberships
  never authorize. Suspended Users cannot bootstrap orgs, cannot log in, and
  existing access tokens are rejected on the next request (`requireAuth`
  re-checks `status` live).
- **Server-controlled ownership:** `createOrganizationWithAdmin` takes
  `userId` from trusted server-side identity only; role/status are set by the
  service, never from client input.

## 2. Authorization & RBAC (REQ-IA-003/005) — IMPLEMENTED UNQU-205

- Deny by default; every route declares required permission; middleware enforces.
- Roles: ORG_ADMIN, OPERATOR (+SUPER_ADMIN only if ADR-001 approves).
- Permissions are org-scoped: `org:read` means read *of that org* — never global.
  There are no global roles or global permissions in the system.
- **Permission catalog** (`server/src/lib/permissions.ts`):

| Role | Permissions |
|---|---|
| `ORG_ADMIN` | `org:read`, `org:manage`, `member:read`, `member:manage`, `event:read`, `event:manage`, `workflow:read`, `workflow:manage`, `counter:read`, `counter:manage`, `assignment:manage`, `queue:read`, `queue:operate`, `ticket:read`, `analytics:read` |
| `OPERATOR` | `org:read`, `counter:read`, `queue:read`, `queue:operate`, `ticket:read` |

- `requirePermission(perm)` resolves the role from the **verified**
  `req.tenant.role` (live membership row). Missing tenant context or any
  unmapped permission → `403 FORBIDDEN` (default deny).
- **Route → permission map (verified by `tests/routeCoverage.test.ts`,
  UNQU-207):**

| Route | Permission |
|---|---|
| `GET /organizations/:orgId` | `org:read` |
| `PATCH /organizations/:orgId` | `org:manage` |
| `GET /organizations/:orgId/members` | `member:read` |
| `GET /organizations/:orgId/members/:userId` | `member:read` |
| `POST /organizations/:orgId/members` | `member:manage` |
| `PATCH /organizations/:orgId/members/:userId` | `member:manage` |
| `DELETE /organizations/:orgId/members/:userId` | `member:manage` |
| `GET /organizations/:orgId/events` | `event:read` |
| `POST /organizations/:orgId/events` | `event:manage` |
| `GET /events/:eventId` | `event:read` (parent-resolved tenant) |
| `PATCH /events/:eventId` | `event:manage` (parent-resolved tenant) |
| `POST /events/:eventId/activate` | `event:manage` (parent-resolved tenant) |
| `POST /events/:eventId/archive` | `event:manage` (parent-resolved tenant) |
| `GET /events/:eventId/workflows` | `workflow:read` (tenant via event) |
| `POST /events/:eventId/workflows` | `workflow:manage` (tenant via event) |
| `GET /workflows/:workflowId` | `workflow:read` (parent-resolved tenant) |
| `PATCH /workflows/:workflowId` | `workflow:manage` (parent-resolved tenant) |
| `POST /workflows/:workflowId/activate` | `workflow:manage` (parent-resolved tenant) |
| `POST /workflows/:workflowId/archive` | `workflow:manage` (parent-resolved tenant) |

  `/workflows/:workflowId` routes resolve tenant via
  `createParentTenantContext` (UNQU-303): workflowId → owning orgId → same
  membership/org-active verification; missing and cross-tenant workflows yield
  identical `404 WORKFLOW_NOT_FOUND`. Workflow creation verifies the parent
  event belongs to the same tenant inside the creation transaction.

  `/events/:eventId` routes resolve tenant via
  `createParentTenantContext` (UNQU-302): eventId → owning orgId → same
  membership/org-active verification; missing and cross-tenant events yield
  identical `404 EVENT_NOT_FOUND`.

  The coverage test introspects the real router stack and fails if any
  org-scoped route loses `requireAuth → tenantContext → requirePermission`.
- **Service trust boundaries (UNQU-207 audit):** `organization.service`
  admin ops (`inviteMember`/`revokeMembership`/`changeMembershipRole`)
  self-verify the actor is an active ORG_ADMIN inside their transaction —
  they are safe internal primitives AND safe route delegates.
  `updateOrganizationDetails` trusts its caller's tenant scope (route
  enforces `org:manage`) and additionally filters `status:'active'` to
  close the suspension TOCTOU window. `membership.service` functions take
  `req.tenant` as their only scope source. `auth.service.registerUser` is
  the sole pre-tenant path — it creates a NEW org for the registering user
  and needs no membership check by design.
- Object-level checks: operator may only act on assigned counters/steps; customers only
  their own tickets (REQ-QM-014, REQ-CO-005) — enforced by services in UNQU-503/507/706.
- Client-supplied roles/statuses are rejected by strict Zod schemas and are
  never consulted for authorization.

## 3. Tenant Isolation (REQ-IA-005/006/007 — critical) — DEFINED UNQU-201

Architecture: ADR-001 ACCEPTED — shared DB, `organizationId` on org-owned docs,
membership-based roles, server-side enforcement.

### 3.1 Context resolution — IMPLEMENTED UNQU-205

- JWT identifies the **user only** (`sub`). Org context is resolved per request:
  route target (`:orgId` or parent resource) → `organizationId` → verify
  `memberships(userId, organizationId, status=active)` AND
  `organizations.status=active`.
- **Implementation:** `middleware/tenantContext.ts` (`createTenantContext`,
  default param `orgId`). The param is the authoritative target; conflicting
  client hints (`x-organization-id` header, `organizationId` in query/body)
  → `400 TENANT_MISMATCH`. Nonexistent org or absent/ineligible membership
  (incl. `invited`/`removed`) → uniform `404 ORGANIZATION_NOT_FOUND`
  (non-enumerating). Active member of suspended org → `403 ORGANIZATION_SUSPENDED`.
- Result attached as `req.tenant = { userId, organizationId, role }` —
  trusted, server-verified fields only. Services receive org scope **only**
  from this context — never from `req.body`/`req.query`.
- Middleware order on org routes: `requireAuth → validate → tenantContext →
  requirePermission → controller`.
- Membership freshness: re-verified against the DB on **every** request —
  revocation is effective immediately (tested).

### 3.2 Data-access rules (convention IMPLEMENTED UNQU-205; first module enforced UNQU-206)

- Every org-owned query carries `organizationId` (DATABASE_SCHEMA.md §5) —
  use `tenantOrgFilter(req.tenant)` (`server/src/lib/tenantScope.ts`) as the
  filter fragment for finds, updates, deletes, and aggregation `$match`.
- By-id access resolves the parent chain (event→org, counter→event→org,
  ticket→event→org) and verifies org match — this is the IDOR defense.
- Writes set `organizationId` server-side; updates/deletes are conditional on
  `{ _id, organizationId, ...guard }`.
- Client-supplied `organizationId`, `eventId`, `counterId`, `workflowId` are
  treated as *lookup hints*, validated against tenant context before use.
- **Parent-resource authz (IMPLEMENTED, UNQU-206):** member routes resolve the
  child (`memberships`) strictly inside the parent org —
  `{ organizationId: req.tenant.organizationId, userId }`; cross-tenant IDs →
  404. `memberships.userId`/`organizationId` are schema-immutable (no
  reparenting). Role/status writes delegate to transactional services that
  re-verify the actor is an active ORG_ADMIN (last-admin invariant kept).
- **Future modules:** every org-owned doc carries server-set `organizationId`;
  cross-doc references must be validated same-tenant (valid ObjectId ≠ valid
  relationship); ownership fields immutable where reparenting is forbidden —
  contract in DATABASE_SCHEMA.md §5.
- No reparenting: documents never move between organizations.
- Denormalized `organizationId` on child docs is written once at creation from
  the verified parent — drift is impossible by construction (no move op).

### 3.3 Real-time isolation (UNQU-602/603)

- Socket handshake requires the same JWT; socket knows `userId` only.
- Every room join is authorized server-side: resolve resource → org →
  membership (or OperatorAssignment / ticket-token credential for customers).
- Room names embed tenant: `org:<orgId>`, `event:<orgId>:<eventId>`,
  `counter:<orgId>:<counterId>`, `ticket:<ticketId>`.
- Emit only to authorized rooms, only post-commit.
- Revocation: disconnect or revalidate on membership change.

### 3.4 Customer (anonymous) boundary

- Customers authenticate implicitly via ticket lookup token scoped to an event
  (ADR-005). They may read ONLY their own ticket's queue state — never org
  member data, never other tickets. Lookup endpoint must rate-limit and treat
  token as a credential (no enumeration-friendly errors).

### 3.5 Testing requirements

- UNQU-206: cross-tenant API access tests (must 403/404).
- UNQU-907: full cross-tenant suite — API **and** socket level — release blocker.

## 4. Input Validation & Injection

- Zod schemas on **every** request body/params/query (UNQU-106); reject unknown fields.
- MongoDB: use Mongoose parameterized queries — no string-concatenated queries; sanitize
  any `$where`/regex inputs (prefer exact match; escape regex if unavoidable).
- Output encoding handled by React (no `dangerouslySetInnerHTML` with user data).

## 5. API & Transport Security

- HTTPS only in production; HSTS; CORS restricted to known frontend origins.
- Security headers (helmet or equivalent).
- Rate limiting: auth endpoints strict; queue mutations moderate; global sane defaults.
- Request size limits; timeout on slow requests.

## 6. Socket.IO Security

- Same JWT verification as REST on handshake (`auth.token`).
- Re-verify authorization on room join; disconnect on membership revocation (or short
  revalidation interval).
- No sensitive payloads beyond what the room's audience may see.
- Broadcast only post-commit events (QUEUE_ENGINE.md §11).

## 7. Secrets & Configuration

- `.env` gitignored; `.env.example` committed with placeholders only.
- JWT secret, DB URI credentials, any API keys via environment/secret manager — never in code/docs/logs.
- **JWT secret (IMPLEMENTED, UNQU-204):** `JWT_SECRET` env var, minimum 32
  chars enforced at boot (fail-fast); generate via
  `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`.
  `JWT_ISSUER`/`JWT_AUDIENCE` also env-configured. Never logged or returned.
- Rotate secrets on suspicion; rotating `JWT_SECRET` invalidates all tokens.
  Document rotation in deployment runbook (UNQU-1007).

## 8. Data Protection & Privacy

- Customer PII (phone/email for notifications, if collected) minimized; document retention.
- ProcessLogs/tickets may contain customer references — access controlled same as tickets.
- Audit trail: config changes + privileged ops logged with actor (UNQU-414 + admin audit —
  consider dedicated admin-audit collection; open item for UNQU-205/414).

## 9. Logging & Monitoring

- Structured logs; **never log** passwords, tokens, JWTs, full PII.
- Log auth failures, privilege changes, tenant-denial events (security signal, not noise).
- Error responses leak no stack traces in production (UNQU-105).

## 10. Dependency & Supply Chain

- Pin dependency versions; prefer releases ≥7 days old; run `npm audit` in CI.
- No unused/unvetted packages; review before adding (AGENTS.md §4).

## 11. Pre-Release Checklist (feeds UNQU-908/910)

- [ ] Auth: token expiry, revocation path, password policy enforced.
- [ ] AuthZ: permission matrix tested per role.
- [ ] Tenant: cross-tenant suite green (API + sockets).
- [ ] Validation: fuzzed inputs rejected; no 500s on malformed data.
- [ ] Rate limits active on auth + issuance endpoints.
- [ ] Secrets scan clean (`git log` + files); `.env.example` only placeholders.
- [ ] Headers/CORS/HTTPS verified in staging.
- [ ] Logs contain no secrets/PII.
