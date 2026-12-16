# API_DESIGN.md — UNQU-301 (logical boundaries — no endpoints implemented)

Conventions preserved: envelope `{success,data|error}`, `HttpError`, Zod at
boundary, middleware order `requireAuth → validate → tenantContext →
requirePermission → controller`, `tenantOrgFilter` for scoped queries,
parent-resource resolution via route params (UNQU-205/206 pattern).

Authz shorthand: `org:read/manage`, `event:*`, `workflow:*`, `counter:*`,
`assignment:manage`, `queue:read/operate`, `ticket:read`, `member:*`,
`analytics:read` — from `lib/permissions.ts` (15 permissions, unchanged).

## Identity & tenancy (IMPLEMENTED — reference only)

| Op | Route concept | Permission | Notes |
|---|---|---|---|
| register/login/me | `/auth/*` | public/user | done UNQU-204 |
| get/update org | `GET/PATCH /organizations/:orgId` | org:read/manage | done |
| member CRUD | `/organizations/:orgId/members[/:userId]` | member:read/manage | done UNQU-206 |

## Events (PROPOSED — UNQU-302)

| Op | Route concept | Permission | Tenant scope | Errors | Txn |
|---|---|---|---|---|---|
| list events | `GET /organizations/:orgId/events` | event:read | tenantOrgFilter + optional status filter; pagination `(createdAt,_id)` cursor | 400/401/403/404 | no |
| get event | `GET /events/:eventId` (parent-resolve→org) | event:read | resolve event→orgId→membership; cross-tenant 404 | 404 | no |
| create event | `POST /organizations/:orgId/events` | event:manage | orgId from tenant; `tokenPrefix` default org settings | 400 dup-prefix? (non-unique — allow), 409 slug-like conflicts n/a | no |
| update event | `PATCH /events/:eventId` | event:manage | scoped `{_id, organizationId}` update; archive guard BR-EVT-02 | 409 TICKETS_ACTIVE on archive | no |
| activate/archive | `POST /events/:eventId/activate|archive` | event:manage | status machine per WORKFLOW_LIFECYCLES §3 (Event) | 409 invalid transition | no |

Validation: strict Zod; `organizationId`/`status`-beyond-allowed rejected.

## Workflows & versions (PROPOSED — UNQU-303–314)

| Op | Route concept | Permission | Notes |
|---|---|---|---|
| list/get workflows | `GET /events/:eventId/workflows[/:workflowId]` | workflow:read | parent-resolve event→org |
| create workflow | `POST /events/:eventId/workflows` | workflow:manage | event resolved in tenant ctx; BR-WF-04 one-active rule at activation |
| create draft version | `POST /workflows/:workflowId/versions` | workflow:manage | copies current draft or blank |
| edit draft steps | **SUPERSEDED 2026-12-08** — owner Decision 1: granular REST, not array-replace. Canonical: `POST /workflowversions/:versionId/steps` (UNQU-304 add), `PATCH …/steps/:stepKey` (UNQU-305), `DELETE …/steps/:stepKey` (UNQU-306), `PUT …/steps/order` (UNQU-307); DRAFT only; `workflow:manage` |
| publish | `POST /versions/:versionId/publish` | workflow:manage | BR-WF-02 validation; txn flips activeVersionId; ProcessLog entry | 400 validation, 409 already-published |
| activate/rollback | `POST /workflows/:workflowId/activate` `{versionId}` | workflow:manage | txn re-point activeVersionId to PUBLISHED version | 404/409 |

## Counters & assignments (PROPOSED — UNQU-501–507)

| Op | Route concept | Permission | Notes |
|---|---|---|---|
| counter CRUD | `/events/:eventId/counters[/:counterId]` | counter:read/manage | code unique per event → 409 COUNTER_CODE_TAKEN |
| assign operator | `POST /counters/:counterId/assignments` `{userId}` | assignment:manage | BR-CO-01 membership check; txn + ProcessLog |
| revoke | `DELETE /counters/:counterId/assignments/:userId` | assignment:manage | status→removed, immediate |
| operator's counters | `GET /organizations/:orgId/my/counters` | queue:read (operator) | filtered by active assignments — REQ-CO-005 |

## Queue engine (PROPOSED — UNQU-401–414)

| Op | Route concept | Permission + object check | Notes |
|---|---|---|---|
| issue ticket | `POST /events/:eventId/tickets` `{idempotencyKey, customerRef?}` | event ticket-issuance — **open:** public customer op vs `ticket:issue`? Recommend: customer-facing public endpoint w/ rate limit + event active check (BR-EVT-03); staff issue optional `queue:operate` | idempotent; returns token+tracking ref |
| ticket status (customer) | `GET /tickets/lookup?event&token` or `/tickets/:ticketId` w/ token credential | ticket-token credential (no membership) | scoped to ticket's own event only |
| queue snapshot | `GET /events/:eventId/queue` | queue:read + member, or counter-scoped for operators | aggregated WAITING lists per step |
| call-next | `POST /counters/:counterId/call-next` | queue:operate + active assignment on counter | atomic claim BR-Q-04; 409 QUEUE_EMPTY |
| start/complete/recall/skip | `POST /tickets/:ticketId/{serve,complete,recall,skip}` | queue:operate + assignment covering ticket's step+counter | state machine enforced; ProcessLog each |
| ticket detail/history | `GET /tickets/:ticketId` (+`/logs`) | ticket:read member / credential holder | parent-resolve ticket→event→org |
| history list | `GET /events/:eventId/tickets?status=` | ticket:read | tenant-scoped, paginated |

## Analytics & realtime (PROPOSED — UNQU-801+, 601–607)

- `GET /events/:eventId/stats|reports` — `analytics:read`, tenant-filtered aggregations (BR-X-05).
- Socket.IO: handshake JWT → `socket.userId`; room join authorized per
  ADR-007 (`org|event|counter|ticket` rooms); emits post-commit only.

## Cross-cutting API rules

- Every org-owned route follows the UNQU-205/206 chain; parent-resource params
  (`eventId`, `counterId`, `ticketId`, `workflowId`, `versionId`) resolve
  upward to org — scoped lookup = authorization check.
- Errors reuse existing codes: `TENANT_MISMATCH`, `ORGANIZATION_NOT_FOUND`,
  `MEMBERSHIP_NOT_FOUND`, `FORBIDDEN`, `VALIDATION_ERROR`, plus new domain
  codes (`INVALID_TRANSITION`, `QUEUE_EMPTY`, `TICKETS_ACTIVE`,
  `WORKFLOW_VERSION_IMMUTABLE`, `COUNTER_CODE_TAKEN`, `IDEMPOTENCY_CONFLICT`)
  — registered in API_DOCUMENTATION error catalog at implementation time.
- Bulk ops: none in MVP scope; any future batch endpoint must validate every
  item tenant-scoped (DATABASE_SCHEMA §5).
