# SYSTEM_ARCHITECTURE.md — UnQU

> **Status (2026-12-05):** Phase 1 foundation is **implemented and verified**
> (scaffold, env config, envelope, error handling, validation, logging, health
> endpoint — see CURRENT_STATE.md). Tenant/identity architecture is **DEFINED**
> per UNQU-201 + ADR-001 (ACCEPTED); auth/RBAC/tenant enforcement code lands in
> Phase 2 (UNQU-202+). Sections below distinguish IMPLEMENTED vs DEFINED vs
> PROPOSED.

---

## 1. High-Level Architecture

Modular monolith: a single deployable backend (Node.js/Express) serving REST +
Socket.IO, a React SPA frontend, and MongoDB as the system of record.

```mermaid
flowchart LR
    subgraph Clients
        ADMIN[Admin UI]
        OP[Operator UI]
        CUS[Customer UI]
    end
    subgraph Frontend["React SPA (Vite + TS + Tailwind) — IMPLEMENTED shell"]
        ROUTER[React Router]
        API[API client]
        SOCK[Socket.IO client]
    end
    subgraph Backend["Express Server (Node + TS) — IMPLEMENTED foundation"]
        MW[AuthN/AuthZ middleware — Phase 2]
        TEN[Tenancy middleware — Phase 2]
        CTRL[Controllers]
        SVC[Services<br/>queue engine, workflow, tenancy]
        VAL[Zod validation — IMPLEMENTED]
        SIO[Socket.IO gateway — transport IMPLEMENTED]
    end
    DB[(MongoDB + Mongoose) — connection IMPLEMENTED]

    ADMIN & OP & CUS --> ROUTER
    ROUTER --> API & SOCK
    API -->|REST/JSON| MW --> TEN --> CTRL --> VAL --> SVC
    SVC --> DB
    SVC --> SIO
    SIO <-->|websocket| SOCK
```

**Key boundary:** the queue engine lives entirely in backend services. The frontend
renders state; it never decides transitions (AGENTS.md §6.1).

## 2. Frontend Architecture

- **Stack (implemented):** React 18, TypeScript strict, Vite 5, Tailwind CSS v4,
  React Router 6. shadcn/ui components added per feature (not yet initialized).
  Server-state library (TanStack Query or equivalent) — decision deferred to
  first data-fetching feature (UNQU-202/302).
- **Structure (implemented + target):**

```text
client/src/
├── main.tsx, App.tsx        # router shell — IMPLEMENTED
├── components/layout/       # AppLayout — IMPLEMENTED
├── lib/api.ts               # envelope-aware fetch client + ApiError — IMPLEMENTED
├── pages/                   # route pages — IMPLEMENTED (Home, NotFound)
└── features/<feature>/{components,pages,hooks,api.ts}   # added per feature
```

- All mutations go through `lib/api.ts`; all live updates through a socket client
  (added in Phase 6) with resync fallback (REQ-RT-005).

## 3. Backend Architecture

Layered structure (**implemented**):

```text
server/src/
├── index.ts            # bootstrap: http server + socket.io + mongoose connect — IMPLEMENTED
├── app.ts              # createApp() factory: helmet, cors, json, requestLogger,
│                       #   routes, notFound + error handlers — IMPLEMENTED
├── config/             # env (Zod, fail-fast), database — IMPLEMENTED
├── controllers/        # health.controller.ts — IMPLEMENTED; domain controllers per module
├── routes/             # health.routes.ts, index.ts — IMPLEMENTED; per-resource routers added per feature
├── middleware/         # requestLogger, validate (Zod), errorHandler — IMPLEMENTED
│                       #   authenticate (JWT, UNQU-204), rateLimit — IMPLEMENTED;
│                       #   tenantContext + authorize (UNQU-205) — IMPLEMENTED;
│                       #   parent-resource tenant resolution — UNQU-206
├── lib/                # apiResponse envelope, logger — IMPLEMENTED
├── services/           # domain services — Phase 2+ (queue engine, workflow, tenancy)
└── models/             # Mongoose schemas — Phase 2+ (UNQU-202 first)
```

- **Controllers** parse/validate requests, call services, shape responses.
- **Services** hold business logic (queue transitions, versioning, tenancy scoping).
- Business rules never in routes or React components.

## 4. Multi-Tenancy Architecture (DEFINED — UNQU-201, ADR-001 ACCEPTED)

Shared MongoDB; tenant = Organization; isolation via `organizationId` on every
org-owned document; membership-based roles; enforcement entirely server-side.

### 4.1 Tenant context resolution — IMPLEMENTED UNQU-205

```mermaid
sequenceDiagram
    participant C as Client
    participant M as Tenant middleware
    participant D as MongoDB
    C->>M: request + Bearer JWT (+ route params: orgId/eventId/...)
    M->>M: verify JWT → userId (UNQU-204)
    M->>D: resolve target org (param or parent resource lookup)
    M->>D: find membership (userId, organizationId, status=active)
    alt member
        M->>M: attach req.tenant = { userId, organizationId, role }
        M->>C: proceed → controller → service (orgId from ctx only)
    else not member / suspended org
        M-->>C: 403 TENANT_ACCESS_DENIED (or 404 — never partial data)
    end
```

Rules:

1. **Client-supplied `organizationId` is never authoritative.** It may appear in
   routes (`/organizations/:orgId/...`) as a *request target*; the backend
   verifies membership before honoring it.
2. **Nested resources resolve upward:** `eventId`/`counterId`/`ticketId` →
   parent chain → `organizationId` → membership check. The scoped lookup IS the
   authorization check (prevents IDOR).
3. **`req.tenant` is the only source of org scope** for services. Service
   signatures take `organizationId` explicitly; controllers pass
   `req.tenant.organizationId` — never `req.body.organizationId`.
4. **Writes:** `organizationId` is set server-side at creation; update/delete
   queries always include it (see DATABASE_SCHEMA.md §5).
5. **Membership freshness:** checked per request (UNQU-206 may add short-TTL
   cache — invalidation on membership change required if adopted).
6. **Suspended orgs:** membership check also verifies `organizations.status =
   active`; suspension denies all member access.

**Parent-resource resolution (contract, UNQU-206):** the same middleware
pattern applies to nested resources — resolve the parent (`eventId`,
`counterId`, `ticketId`) → derive its `organizationId` → run the identical
membership + org-status verification → attach `req.tenant`. The scoped
parent lookup IS the authorization check (IDOR defense). First instance
implemented: `/organizations/:orgId/members/:userId` — the membership child
is fetched with `{ organizationId: req.tenant.organizationId, userId }`,
so cross-tenant member IDs resolve to 404. Deeper chains
(org→event→counter→ticket) land with their modules (UNQU-302/501/401);
`createTenantContext(param)` already accepts custom param names, and a
resolver variant is the documented extension point — do not add it until a
real parent resource exists.

### 4.2 Tenant isolation boundaries

| Boundary | Enforcement |
|---|---|
| REST reads/writes | scoped queries per DATABASE_SCHEMA.md §5 |
| Nested resources | parent-resolution + org match before action |
| Socket.IO rooms | §5.2 — join authorization per room |
| Background jobs (future) | per-org unit of work; no cross-tenant scans |
| Analytics/reports | always filtered by `organizationId` of requester |
| Customer (anonymous) access | ticket-token credential scoped to event — no org membership required, no org data beyond the ticket's own event scope |

### 4.3 Real-time (Socket.IO) tenant isolation (DEFINED — implement UNQU-602/603)

- Handshake authenticated with the same JWT as REST (`auth.token`).
- Socket identity = `userId`; **no org context is trusted from the client**.
- Room join requests (`{ eventId }`, `{ ticketId }`, `{ counterId }`) are
  authorized server-side by resolving the resource → org → membership (or
  OperatorAssignment for counter rooms; ticket-token possession for customer
  ticket rooms).
- **Room naming embeds the tenant:** `org:<orgId>`,
  `event:<orgId>:<eventId>`, `counter:<orgId>:<counterId>`,
  `ticket:<ticketId>` (ticket ids are unguessable ObjectIds; join still
  authorized). Embedding orgId in room names prevents cross-tenant broadcast
  collisions and makes mis-authorization detectable.
- Server emits only to rooms the emitting context is authorized for, and only
  after committed DB writes.
- Membership revocation: sockets revalidate on join; long-lived sockets should
  be disconnected on revocation (UNQU-603 decides mechanism — e.g., per-socket
  org set + targeted disconnect).

### 4.4 Organization bootstrap (IMPLEMENTED — UNQU-203)

`services/organization.service.ts` is the only path that creates tenants:

- `createOrganizationWithAdmin({ userId, name, slug, settings? })` — runs in a
  MongoDB transaction: verifies the user exists+active → creates Organization →
  creates Membership(`ORG_ADMIN`, `active`, `invitedBy=userId`). Commit is
  all-or-nothing; duplicate slug → `409 ORGANIZATION_SLUG_TAKEN`.
- `inviteMember` / `revokeMembership` / `changeMembershipRole` — transactional
  admin operations; actor must be active ORG_ADMIN of an active org; last-admin
  invariant enforced via `adminOpsVersion` write-conflict serialization.
- **Deployment requirement:** transactions need a replica set — standalone
  `mongod` cannot execute them (dev: `mongod --replSet rs0` + `rs.initiate()`;
  Atlas qualifies). No non-atomic fallback exists by design.
- Reusable by the future register/org-bootstrap API (UNQU-204) — `userId`
  comes from authenticated identity, never the client.

## 5. Communication Flows

### 5.1 REST

- JSON only; envelope `{ success, data | error }` — **IMPLEMENTED**
  (`lib/apiResponse.ts`); client mirror in `client/src/lib/api.ts`.
- Auth: `Authorization: Bearer <JWT>` — **IMPLEMENTED** (UNQU-204).
- Tenant scope: resolved per §4.1 — never from client-supplied org IDs alone.
  **IMPLEMENTED** (UNQU-205): `tenantContext` middleware attaches
  `req.tenant`; `requirePermission` enforces `lib/permissions.ts`.
- Validation: Zod at the boundary — **IMPLEMENTED** (`middleware/validate.ts`).

### 5.2 Socket.IO

- Handshake JWT auth — Phase 6 (UNQU-602). Transport + connection logging
  **IMPLEMENTED** in `index.ts`.
- Rooms per §4.3. Server emits post-commit only.
- Events: **`queue:updated`** `{action, eventId, ticket:{id,token,status,currentStepKey}, occurredAt}` → `event:<org>:<eventId>` (+ `counter:<org>:<counterId>` when known) — **IMPLEMENTED UNQU-604**; `counter:updated` **IMPLEMENTED UNQU-605**: `{counterId, counter:{code,name,status,availability}, reason, occurredAt}` → `counter:<org>:<counter>` room on call-next(busy)/recall+complete(derived state)/counter status PATCH; `ticket:sync` **IMPLEMENTED UNQU-607**: `{ticketId,token,status,currentStepKey,stateChangedAt,emittedAt}` emitted to the joining socket only on ticket-room subscribe — authoritative resync primitive (reconnect→re-auth→subscribe→snapshot→live events). `ticket:updated` **IMPLEMENTED UNQU-606/607** (now incl. `stateChangedAt`): `{ticketId,token,status,currentStepKey,occurredAt}` → `ticket:<ticketId>` room; customer sockets auth via `auth.lookupToken` (preferred, UNQU-705) or legacy `auth.ticketId` capability — subscribe restricted to bound ticket only; staff JWT path unchanged.

### 5.3 Auth + tenancy flow

```mermaid
sequenceDiagram
    participant C as Client
    participant B as Backend
    participant D as MongoDB
    C->>B: POST /auth/login
    B->>D: verify user + hash
    B-->>C: JWT access token (+refresh if adopted)
    C->>B: REST calls (Bearer) e.g. GET /organizations/:orgId/events
    B->>B: verify JWT → userId
    B->>D: membership(userId, orgId, active)? + org active?
    B->>B: req.tenant = { userId, organizationId, role }
    B->>D: events.find({ organizationId }) — scoped
    B-->>C: data
    C->>B: Socket.IO connect (auth token)
    B->>B: verify JWT → socket.userId
    C->>B: join event:<orgId>:<eventId>
    B->>D: membership check → allow/deny join
```

## 6. Queue Processing Flow (design — details in QUEUE_ENGINE.md)

Unchanged from prior draft; all queue operations execute inside tenant context:
every ticket/counter/event lookup is org-scoped, transitions are validated
against the ticket's bound `workflowVersionId`, and ProcessLog entries carry
`organizationId` for audit isolation.

## 7. Component Responsibilities

| Component | Responsibility | Must NOT do |
|---|---|---|
| React UI | Render state, collect input, call APIs, subscribe to sockets | Decide queue transitions, compute authoritative positions, assert org authority |
| API controllers | HTTP concerns, validation, response shaping | Business rules, tenant decisions |
| Tenant middleware | Resolve + verify org context per request | Trust client orgIds |
| Queue service | Token issuance, transitions, concurrency safety, logging | HTTP concerns; unscoped queries |
| Workflow service | Version lifecycle, validation, step ordering | Queue execution |
| Socket gateway | Authenticated, authorized rooms; post-commit broadcast | Authoritative state changes; trusting client room names |
| MongoDB | Persistence, uniqueness, atomic counters | Business logic |

## 8. Deployment Architecture (proposed)

- Single backend process (Node) + static frontend build (CDN/nginx or host).
- MongoDB managed instance. Socket.IO requires sticky sessions or single
  instance initially — document if scaling horizontally (deferred).
- Env-based config (`.env.example` committed, `.env` gitignored — IMPLEMENTED);
  secrets outside repo. See SECURITY_GUIDELINES.md.

## 9. Current vs. Proposed

| Aspect | Current (verified 2026-12-05) | Target |
|---|---|---|
| Repo layout | `client/` + `server/` per ADR-002 (ACCEPTED) | same |
| Backend code | Foundation only: app factory, config, envelope, errors, validation, logging, health, socket transport | + auth, tenancy, domain modules |
| Frontend code | Router shell, layout, API client, Tailwind | + feature modules per phase |
| Database | Mongoose connected; zero collections | users/orgs/memberships → domain collections |
| Tenancy | Architecture DEFINED (UNQU-201); no enforcement code | middleware + scoped services + socket auth (UNQU-206/602/603) |
| Decisions | ADR-001, ADR-002 ACCEPTED; ADR-003–006 PROPOSED | — |
