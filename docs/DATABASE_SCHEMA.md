# DATABASE_SCHEMA.md — UnQU

> **Status (2026-12-06):** `users`, `organizations`, `memberships`
> collections are **IMPLEMENTED + VERIFIED** (UNQU-202/203 — models in
> `server/src/models/`, bootstrap + admin-ops service in
> `server/src/services/organization.service.ts`, tests in `server/tests/`).
> Later-phase collections (events → processlogs) remain design-level proposals
> carried forward; they will be finalized in their own tasks
> (UNQU-301/401/501).

---

## 1. Conventions (defined UNQU-201)

- **`organizationId`:** `ObjectId` on every org-owned document; required;
  indexed; always set by the backend from verified tenant context — never
  accepted from client input (see SYSTEM_ARCHITECTURE.md §4.1).
- **Denormalization:** `organizationId` is stored directly on org-owned docs even
  when reachable via a parent (`eventId`, `workflowId`) — tenant-scoped queries
  must never require a join. Consistency enforced in services (parent's org
  verified before child write).
- **`createdAt`/`updatedAt`:** Mongoose `timestamps: true` on all collections.
- **IDs:** `ObjectId`; human-facing strings (`token`, `slug`, counter `code`)
  carry their own uniqueness rules below.
- **Soft-delete vs. archive:** `status`/`archived` flags preferred over deletes
  for auditability (events, workflows, memberships `removed`).
- **Tenant-scoped uniqueness:** uniqueness is evaluated *within* the tenant
  where the identifier is org-facing (e.g., counter `code` unique per event,
  token unique per event) and *globally* where the identifier is platform-facing
  (user `email`, org `slug`). Never make an org-facing identifier globally
  unique — it leaks cross-tenant existence and breaks per-tenant numbering.

## 2. Identity & Tenancy Collections (defined UNQU-201)

### `users` — GLOBAL — **IMPLEMENTED (UNQU-202)**
| Field | Type | Required | Notes |
|---|---|---|---|
| name | String | yes | trimmed; display name |
| email | String | yes | trimmed + lowercased by Mongoose; format-validated; unique |
| passwordHash | String | yes | scrypt hash (`scrypt$N$r$p$salt$key`); `select:false` + stripped by `toJSON`/`toObject` transforms |
| status | enum | yes | `active \| suspended`; default `active` |
| authVersion | Number | yes | default `0`; JWT `av` claim must match — increment to invalidate all tokens (UNQU-204) |
| createdAt/updatedAt | Date | auto | Mongoose timestamps |

Indexes:
- `email` — **unique** (verified present via `collection.indexes()` in tests).
  Justification: login lookup + registration duplicate check are the only
  access paths; DB-level uniqueness rejects concurrent duplicates (tested).

Implementation notes: model at `server/src/models/user.model.ts`; hashing
helpers at `server/src/lib/password.ts` (Node `crypto.scrypt`, N=16384 r=8
p=1, 16-byte random salt, `timingSafeEqual` verify). No organization,
membership, or role fields — global identity only.

### `organizations` — TENANT ROOT — **IMPLEMENTED (UNQU-203)**
| Field | Type | Required | Notes |
|---|---|---|---|
| name | String | yes | trimmed |
| slug | String | yes | trimmed + lowercased; pattern `^[a-z0-9]+(-[a-z0-9]+)*$`; **immutable** (schema `immutable` + update-hook rejection); globally unique; reserved-slug validated |
| status | enum | yes | `active \| suspended`; default `active` |
| settings | Mixed | no | timezone, token-prefix defaults |
| adminOpsVersion | Number | auto | internal concurrency guard ($inc'd inside admin-mutation transactions); `select:false` |
| createdAt/updatedAt | Date | auto | |

Indexes:
- `slug` — **unique** (verified via `collection.indexes()`). Slugs are
  platform-facing → global uniqueness.

Slug policy (implemented): normalize trim+lowercase; reject reserved slugs
(`RESERVED_ORG_SLUGS` in `organization.model.ts`: admin, api, app, assets,
auth, billing, cdn, dashboard, docs, help, login, mail, register, settings,
static, status, support, www); immutable after creation; **never released** —
suspended orgs keep their slug; no deletion workflow exists.

### `memberships` — USER↔ORG BINDING — **IMPLEMENTED (UNQU-203)**
| Field | Type | Required | Notes |
|---|---|---|---|
| userId | ObjectId → users | yes | **immutable** (UNQU-206) — membership can never be reparented |
| organizationId | ObjectId → organizations | yes | the tenant key; **immutable** (UNQU-206) |
| role | enum | yes | `ORG_ADMIN \| OPERATOR` (UNQU-205 may extend) |
| status | enum | yes | `invited \| active \| removed`; default `active` |
| invitedBy | ObjectId → users | no | audit for future invite flow |
| invitedAt | Date | no | |
| createdAt/updatedAt | Date | auto | |

Indexes (all verified via `collection.indexes()` in tests):
- `(userId, organizationId)` — **unique**. One membership per user per org;
  `userId` prefix also serves "user's memberships" lookups.
- `(organizationId, status)` — "list org members" + tenant-middleware
  membership check hot path.
- `(userId, status)` — "my active memberships" (e.g. future `/auth/me`).

**Access rule:** `status` must be `active` for authorization; `invited` and
`removed` deny access (activation flow is UNQU-204+).

**Tenant isolation (IMPLEMENTED, UNQU-206):** member-facing API at
`/organizations/:orgId/members[/:userId]` — every membership read/write is
scoped by `{ organizationId: req.tenant.organizationId, ... }`; a member ID
from another org resolves to 404. Ownership refs (`userId`,
`organizationId`) are schema-`immutable` — verified by test that `$set`
updates cannot reparent a membership. Role/status changes go through the
transactional UNQU-203 services (actor re-verified as active ORG_ADMIN,
last-admin invariant).

**Referential integrity:** `userId`/`organizationId` are ObjectId refs —
existence is enforced in `organization.service.ts` (bootstrap checks active
user; invite checks user exists). Parent-org consistency for admin ops is
enforced transactionally. Mongoose `populate` is never treated as proof of
existence/authorization.

**Transactions:** `createOrganizationWithAdmin`, `changeMembershipRole`,
`revokeMembership`, `inviteMember` all run inside `session.withTransaction` —
**requires MongoDB replica set** (standalone mongod cannot run them; dev
machines must run `mongod --replSet` + `rs.initiate()`, Atlas/managed Mongo
already qualifies). No non-atomic fallback exists — transaction failure fails
the operation safely.

## 3. Org-Owned Collections (design-level; finalized in their tasks)

All carry required `organizationId`. Indexes below are justified by the query
patterns in §5; do not add indexes without a query that needs them.

### `events` — **IMPLEMENTED (UNQU-302)**
`organizationId` (required, **immutable**), name, description?,
`status` (`draft|active|archived`, default `draft`), `tokenPrefix`
(`[A-Z0-9]{2,8}`, uppercased, default from org `settings.tokenPrefix` else
`EVT` — NOT unique per DATABASE_DESIGN), `activeFrom`/`activeUntil`?,
`settings` (Mixed)?, timestamps.
Indexes: `(organizationId, status)` — org event list + active-event
resolution. Implemented at `server/src/models/event.model.ts`; service at
`server/src/services/event.service.ts`. Lifecycle transitions are
status-guarded atomic updates (`draft→active→archived`; idempotent repeat,
409 `EVENT_INVALID_TRANSITION` otherwise). **BR-EVT-02 deferred:** the
archive-requires-no-active-tickets guard lands with the ticket module
(UNQU-401+) — no tickets can exist yet.

### `workflows` — **IMPLEMENTED (UNQU-303)**
`organizationId` (required, **immutable**), `eventId` (required, **immutable**,
same-org verified at create), name, `status`
(`draft|active|archived`, default `draft`), `activeVersionId`? (soft pointer —
UNQU-311/312), timestamps.
Indexes: `(eventId, status)` — event workflow list; **partial unique**
`(eventId)` WHERE `status:'active'` (A-13: ≤1 ACTIVE workflow per event,
DB-enforced + 11000→409 `ACTIVE_WORKFLOW_EXISTS`). Verified deployed on dev
`unqu` DB via `getIndexes()`. Implemented at
`server/src/models/workflow.model.ts`; service at
`server/src/services/workflow.service.ts`.

### `workflowversions` — **IMPLEMENTED (UNQU-303, draft-only)**
`organizationId` (required, **immutable** denorm), `workflowId` (required,
**immutable**), `versionNumber` (int ≥1), `status`
(`DRAFT|PUBLISHED|ARCHIVED`, default `DRAFT` — independent of workflow
status), `publishedAt`/`publishedBy`?, `steps[]` **embedded** (ADR-003/A-01:
`{key, name, position, estimatedDurationSec, enabled, counterIds[]}`),
timestamps.
Indexes: **unique** `(workflowId, versionNumber)`; `(workflowId, status)`.
Workflow creation transactionally creates initial `DRAFT` v1 with `steps:[]`
(rollback-tested). Step editing → UNQU-304+; publish/immutability →
UNQU-311/312. Implemented at `server/src/models/workflowVersion.model.ts`.

### `counters` — **IMPLEMENTED (UNQU-501)**
`organizationId`, `eventId`, `name`, `code`, `status`, `stepKeys[]`.
Indexes: **unique** `(eventId, code)` — code is org-facing, scoped to event;
`(eventId, status)` — active counter list.

### `counterassignments`
`organizationId`, `counterId`, `userId`, `assignedBy/At`, validity window,
`status` (`active|removed`).
Indexes: `(counterId, userId, status)`; `(userId, status)` — "operator's
counters" lookup (UNQU-505/507 hot path).

### `tickets` — **IMPLEMENTED (UNQU-402)**
`organizationId`, `eventId`, `token`, `sequence`, `workflowVersionId`
(immutable), `customerUserId`/`customerRef`, `status`, `currentStepKey`,
`stepEnteredAt`, `issuedAt`, `completedAt`.
Indexes:
- **unique** `(eventId, token)` — IMPLEMENTED unconditional (UNQU-402): sequence
  is monotonic/never-reused (A-11) so no legitimate repeat exists; MongoDB
  partialFilterExpression cannot express `$nin` anyway.
- `(eventId, currentStepKey, status, stepEnteredAt, sequence)` — call-next and
  position hot path.
- `(customerUserId)` — customer history (UNQU-706).
- `(organizationId, status, issuedAt)` — org queue stats — **deferred UNQU-805** (not created).

### `processlogs` — APPEND-ONLY — **IMPLEMENTED (UNQU-402 model; transition writes UNQU-405+)**
`organizationId`, `ticketId`, `eventId`, `stepKey`, `fromStatus`, `toStatus`,
`action`, `actorType`, `actorId`, `counterId`, `occurredAt`, `metadata`.
Indexes: `(ticketId, occurredAt)`; `(eventId, occurredAt)`;
`(organizationId, occurredAt)` — tenant audit queries.
**Never updated or deleted by application flows.**

### `sequences` — **IMPLEMENTED (UNQU-402)**
`_id` = `event:<eventId>:token` (or similar), `value` Long.
Incremented via atomic `findOneAndUpdate $inc`. Tenant scoping inherited through
the event embedded in the key; callers must resolve the event within tenant
context before incrementing.

## 4. Entity Relationships

```text
users ──< memberships >── organizations
organizations ──< events ──< workflows ──< workflowversions (steps embedded)
events ──< counters ──< counterassignments >── users
events ──< tickets >── workflowversions ; tickets ──< processlogs
events ──< sequences (via key)
```

Referential integrity is enforced in **services** (Mongoose `ref` is not a DB
constraint). Every child write verifies the parent's `organizationId` matches
the tenant context before insert.

## 5. Tenant Isolation Rules for Data Access (defined UNQU-201)

| Operation | Required pattern |
|---|---|
| Read list | `find({ organizationId: ctx.organizationId, ...filters })` |
| Read by id | `findOne({ _id: id, organizationId: ctx.organizationId })` — or resolve parent (eventId/counterId) → org first |
| Create | server sets `organizationId: ctx.organizationId`; client-supplied value ignored/rejected |
| Update | `findOneAndUpdate({ _id, organizationId, ...guard })` — guard fields prevent TOCTOU |
| Delete/archive | same scoped pattern; prefer status flags over hard delete |
| Cross-resource | never trust `eventId`/`counterId`/`workflowId` in body — resolve → verify org → then act |

**Nested resources:** isolation is inherited — a counter is only reachable via
its event's org; a step only via its workflow version's org; a process log only
via its ticket's org. The scoped parent lookup IS the authorization check.

**Convention helper (IMPLEMENTED, UNQU-205):** `tenantOrgFilter(req.tenant)`
in `server/src/lib/tenantScope.ts` returns `{ organizationId }` from the
verified tenant context — spread it into every org-owned query, update,
delete, and aggregation `$match`. Verified by `tests/tenantScope.test.ts`;
per-module enforcement lands in UNQU-206.

**Cross-tenant reference contract (UNQU-206, for all future modules):**

- Every org-owned document carries `organizationId` set server-side from
  `req.tenant` at creation — client-supplied values are rejected/ignored.
- References between org-owned docs (ticket→event, counter→event, etc.) must
  be validated: the referenced doc must exist AND belong to the same
  `organizationId`. A valid ObjectId is never proof of a valid relationship.
- Ownership fields on child docs (`organizationId`, parent refs) are
  schema-`immutable` where reparenting is forbidden (precedent:
  `memberships.userId`/`organizationId`).
- Unique constraints that must be tenant-scoped are designed per-collection
  (e.g. `memberships(userId, organizationId)` unique — same user may exist in
  many orgs; `organizations.slug` unique — tenant root, global by design).
- Parent-resource API resolution (e.g. `eventId`→org) extends
  `createTenantContext`'s param mechanism — see SYSTEM_ARCHITECTURE §4.1.

**Background jobs (future):** any job iterating org data must carry
`organizationId` in its query/unit of work — never "all tenants" scans without
per-org scoping.

## 6. Consistency & Integrity Notes

- Denormalized `organizationId` can drift if a document is ever moved between
  orgs — such moves are **forbidden** (no reparenting operation exists).
- `activeVersionId` on workflows is a soft pointer; version status is
  authoritative — service must keep them consistent at publish/activate.
- Retention: tickets/processlogs grow unbounded — TTL/archival deferred to
  UNQU-910; documented, not implemented.
- Transactions: **established pattern** (ADR-008) — used for org bootstrap and
  admin ops (UNQU-203); queue-engine multi-doc atomicity revisited per
  ADR-004/UNQU-411 findings.
