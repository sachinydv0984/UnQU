# DOMAIN_MODEL.md — UnQU

> **Status (2026-12-06):** Organization, User, Membership, and tenant
> ownership architecture are **DEFINED** per accepted ADR-001. **User,
> Organization, and Membership models are IMPLEMENTED + VERIFIED**
> (UNQU-202/203 — `server/src/models/`, bootstrap service in
> `server/src/services/organization.service.ts`). This is the design contract
> for UNQU-204+.
> Domain concepts are distinguished from physical MongoDB collections — see
> DATABASE_SCHEMA.md for the physical mapping.

---

## 1. Tenant Architecture (defined UNQU-201)

Per **ADR-001 (ACCEPTED)**: shared MongoDB database, tenant isolation via
`organizationId` on every organization-owned document, membership-based roles,
server-side enforcement.

- An **Organization** is the tenant boundary. Everything a customer experiences
  (events, workflows, counters, tickets) lives inside exactly one organization.
- A **User** is a global identity — a person who can authenticate. Users are NOT
  owned by an organization.
- A **Membership** binds a User to an Organization with an organization-level
  role. A user may hold memberships in multiple organizations; all access is
  evaluated per-membership.
- **Customers** are typically anonymous token-holders (ADR-005 PROPOSED); a
  customer *may* also be a User, in which case `Ticket.customerUserId` links them
  without creating a membership requirement.

## 2. Entity Catalog

### Organization — TENANT ROOT — IMPLEMENTED (UNQU-203)
- **Represents:** A tenant — a college, hospital, government office, bank, etc.
- **Fields (implemented):** `name` (required, trimmed), `slug` (required,
  normalized trim+lowercase, pattern-validated, **immutable**, globally unique,
  reserved-slug checked), `status` (`active | suspended`, default `active`),
  optional `settings`, `adminOpsVersion` (internal concurrency guard),
  timestamps.
- **Deliberately excluded:** contact info, billing, branding — not required by
  any requirement; add only when a feature needs them.
- **Ownership class:** Global root (no `organizationId` — it *is* the tenant).
- **Lifecycle:** created via `createOrganizationWithAdmin` (atomic txn) →
  `active` → `suspended` (data + slug retained; access blocked at auth layer)
  → no deletion workflow exists.
- **Invariants:** slug immutable after creation (schema `immutable` +
  update-hook rejection, tested); suspended orgs fail admin ops with
  `ORGANIZATION_SUSPENDED`; slug never released.

### User — GLOBAL IDENTITY — IMPLEMENTED (UNQU-202)
- **Represents:** A person who can authenticate (org admin, operator, or
  registered customer).
- **Fields (implemented):** `name` (required, trimmed), `email` (required,
  trimmed + lowercased, format-validated, globally unique index),
  `passwordHash` (required, `select:false`, stripped from serialization),
  `status` (`active | suspended`, default `active`),
  `authVersion` (integer, default `0` — token-invalidation counter, UNQU-204),
  timestamps.
- **Ownership class:** Global — no `organizationId`, no role fields (verified
  by test: schema contains no org/membership paths).
- **Invariants:** email unique case-insensitively at the DB index; password
  never stored or returned in plaintext or serialized form; suspension blocks
  authentication globally (enforcement lands with auth middleware).
- **Note:** customers without accounts are not Users (ADR-005).

### Membership — USER↔ORG BINDING — IMPLEMENTED (UNQU-203)
- **Represents:** A user's role within one organization.
- **Fields (implemented):** `userId` → User, `organizationId` → Organization,
  `role` (`ORG_ADMIN | OPERATOR`), `status` (`invited | active | removed`,
  default `active`), `invitedBy`/`invitedAt` (nullable), timestamps.
- **Ownership class:** Membership-owned — carries `organizationId` (it is the
  authoritative record of org access); queries always scoped by it.
- **Invariants (enforced):**
  - Unique `(userId, organizationId)` at DB level — reinvitation reuses the
    record, never duplicates (tested).
  - Role is per-org: a user can be ORG_ADMIN in org A and OPERATOR in org B
    (tested).
  - `removed` memberships deny access (status checked before authorization).
  - **Last-admin protection:** `revokeMembership`/`changeMembershipRole`
    transactions refuse to remove/demote the final active ORG_ADMIN
    (`LAST_ADMIN` 409), serialized via `adminOpsVersion` write-conflict guard —
    concurrent attempts tested.
  - All admin ops require actor = active ORG_ADMIN of an active org
    (interim authz until UNQU-205/206 RBAC middleware).
- **Bootstrap rule:** `createOrganizationWithAdmin` atomically creates org +
  creator's `ORG_ADMIN`/`active` membership in one transaction — an org can
  never exist without its initial administrator.
- **How org context is established:** after JWT auth, the backend resolves the
  requested organization (route param or resource lookup) and verifies an
  `active` membership exists for `(userId, organizationId)` — see
  SYSTEM_ARCHITECTURE.md §4.1.

### Event — ORG-OWNED — IMPLEMENTED (UNQU-302)
- **Represents:** A configured occasion customers queue for.
- **Fields (implemented):** `organizationId` (required, immutable), name,
  description?, `status` (`draft | active | archived`, default `draft`),
  `tokenPrefix` (`[A-Z0-9]{2,8}` uppercased; default org `settings.tokenPrefix`
  else `EVT`; NOT unique), `activeFrom`/`activeUntil`?, `settings`?, timestamps.
- **Ownership:** `organizationId` set server-side from tenant context — never
  from client input.
- **Lifecycle:** `draft → active → archived` via status-guarded atomic
  transitions (idempotent repeat; invalid → `409 EVENT_INVALID_TRANSITION`).
- **Invariants:** tickets only issued for events with a published active
  workflow version (REQ-WF-012); archive-with-active-tickets guard (BR-EVT-02)
  deferred to UNQU-401+ when tickets exist.

### Workflow — ORG-OWNED (via Event) — IMPLEMENTED (UNQU-303)
- **Represents:** Definition container for a customer journey within an event.
- **Fields (implemented):** `organizationId` (immutable), `eventId`
  (immutable, same-org verified), name, `status`
  (`draft|active|archived`), `activeVersionId`? (UNQU-311/312), timestamps.
- **Ownership:** carries `organizationId` directly (denormalized from event) so
  tenant-scoped queries never need a join.
- **Lifecycle:** `draft → active → archived` via status-guarded atomic
  transitions; archived is terminal for UNQU-303.
- **Invariants:** at most one ACTIVE version per workflow; **A-13:** at most
  one ACTIVE workflow per event — partial unique index `{eventId}` WHERE
  `status:'active'` + 11000→409 `ACTIVE_WORKFLOW_EXISTS`; concurrent
  activation verified (exactly one wins). Creation is transactional with the
  initial DRAFT WorkflowVersion v1.

### WorkflowVersion — ORG-OWNED (immutable once published) — IMPLEMENTED (UNQU-303, draft-only)
- **Fields (implemented):** `organizationId` (immutable denorm), `workflowId`
  (immutable), `versionNumber` (≥1, unique per workflow), `status`
  (`DRAFT|PUBLISHED|ARCHIVED` — independent of workflow status),
  `publishedAt`/`publishedBy`?, embedded `steps[]` snapshot (ADR-003
  ACCEPTED/A-01 CONFIRMED).
- **Lifecycle:** DRAFT → PUBLISHED (immutable) → ARCHIVED; rollback =
  re-activate prior version (UNQU-311/312).
- **Invariants:** published versions never mutate; exactly one ACTIVE per
  workflow at a time; initial v1 auto-created with `steps:[]` in the workflow
  creation transaction.

### WorkflowStep — EMBEDDED in WorkflowVersion
- **Attributes:** `key`, `name`, `position`, `estimatedDurationSec`, `enabled`,
  `counterIds[]`.
- **Invariants:** total ordering by `position`; disabled steps skipped per rules;
  a ticket occupies exactly one step at a time.

### Counter — ORG-OWNED (via Event)
- **Fields:** `organizationId`, `eventId`, `name`, `code` (unique per event),
  status, `stepKeys[]` it serves.
- **Invariants:** serves only assigned steps; availability is *derived* from the
  active ticket — never an authoritative stored flag.

### OperatorAssignment — MEMBERSHIP-LEVEL GRANT
- **Represents:** Which user may operate which counter (and when).
- **Fields:** `organizationId`, `counterId`, `userId`, `assignedBy`,
  `assignedAt`, optional validity window, `status` (`active | removed`).
- **Ownership:** org-owned via `counterId`'s event AND explicit `organizationId`.
- **Invariants:** revocation immediate; assignment requires the user to hold an
  active OPERATOR (or higher) membership in the same org — enforced in service.

### Customer — ANONYMOUS OR USER
- **Represents:** Service recipient. MVP: anonymous token-holder (ADR-005);
  optionally a User via `Ticket.customerUserId`.
- **Access rule:** customer access is via unguessable ticket token scoped to its
  event — NOT via membership. Tenant isolation for customers = possession of the
  lookup credential, validated server-side.

### Ticket — ORG-OWNED (central aggregate)
- **Fields:** `organizationId`, `eventId`, `token`, `sequence`,
  `workflowVersionId` (immutable pin), `customerUserId`/`customerRef` (optional),
  `status`, `currentStepKey`, `stepEnteredAt`, timestamps.
- **Lifecycle:** `ISSUED → WAITING → CALLED → SERVING → … → DONE | CANCELLED | SKIPPED`.
- **Invariants:** token unique per event among active tickets; transitions
  server-side only; bound to workflow version at issuance; never mutated by
  workflow edits.

### ProcessLog — ORG-OWNED, APPEND-ONLY
- **Fields:** `organizationId`, `ticketId`, `eventId`, `stepKey`,
  `fromStatus → toStatus`, `action`, `actorType`/`actorId`, `counterId`,
  `occurredAt` (server time), `metadata`.
- **Invariants:** append-only; never updated/deleted by application flows.

### Sequence — SYSTEM-OWNED COUNTER
- **Represents:** Atomic counters (e.g., `event:<eventId>:token`) for unique
  sequencing. Key embeds the owning event; no separate `organizationId` needed —
  scoping inherited via the event reference in the key.
- **Invariants:** incremented only via atomic `findOneAndUpdate $inc`.

## 3. Ownership Classification Summary

| Entity | Class | Tenant key |
|---|---|---|
| Organization | Global root | — (is the tenant) |
| User | Global | — |
| Membership | Membership-owned | `organizationId` + `userId` |
| Event | Org-owned | `organizationId` |
| Workflow | Org-owned | `organizationId` (denormalized) |
| WorkflowVersion | Org-owned | `organizationId` (denormalized) |
| Counter | Org-owned | `organizationId` |
| OperatorAssignment | Org-owned | `organizationId` |
| Ticket | Org-owned | `organizationId` |
| ProcessLog | Org-owned | `organizationId` |
| Sequence | System (event-scoped key) | via key |
| Customer (anonymous) | Public-credential | ticket token, not orgId |

**Rule:** every org-owned document MUST carry `organizationId` set by the
backend from verified tenant context — never accepted from the client.

## 4. Role & Permission Architecture (defined; RBAC implemented in UNQU-205/207)

Two distinct layers — do not conflate:

1. **Authentication** answers *who are you* → JWT `sub` = User id (UNQU-204).
2. **Authorization** answers *what may you do, where* → resolved per request:
   `membership(userId, organizationId).role` → permission set.

- **Global privileges:** none beyond "authenticated user" in MVP.
  `SUPER_ADMIN` is deferred (ADR-001). Platform-level operations (org creation,
  suspension) are a bootstrap/open question recorded for UNQU-203/302 — see
  API_DOCUMENTATION §3.2 note.
- **Organization roles (on Membership):** `ORG_ADMIN` (full control within org:
  events, workflows, counters, members), `OPERATOR` (counter-scoped queue ops
  via OperatorAssignment). Enum extensible; final permission matrix in UNQU-207.
- **Customer access:** not a membership role — governed by ticket-token
  possession rules (UNQU-701+).

## 5. Relationship Summary

```mermaid
erDiagram
    ORGANIZATION ||--o{ MEMBERSHIP : has
    USER ||--o{ MEMBERSHIP : has
    ORGANIZATION ||--o{ EVENT : owns
    EVENT ||--o{ WORKFLOW : has
    WORKFLOW ||--o{ WORKFLOWVERSION : versions
    WORKFLOWVERSION ||--o{ WORKFLOWSTEP : "embeds"
    EVENT ||--o{ COUNTER : has
    WORKFLOWSTEP ||--o{ COUNTER : "served by"
    COUNTER ||--o{ OPERATORASSIGNMENT : staffed_by
    USER ||--o{ OPERATORASSIGNMENT : operates
    EVENT ||--o{ TICKET : issues
    WORKFLOWVERSION ||--o{ TICKET : "bound to"
    TICKET ||--o{ PROCESSLOG : "audit trail"
```

## 6. Key Invariants (cross-entity)

1. **Tenant boundary:** every entity reachable from an Organization carries
   `organizationId`; isolation enforced in services, never in the client.
2. **Version pinning:** `Ticket.workflowVersionId` immutable after issuance.
3. **One active ticket** per customer-contact per event (configurable rule).
4. **FIFO per step:** ordering by `stepEnteredAt` (tie-break `sequence`).
5. **Terminal states are final:** DONE/CANCELLED/SKIPPED never reopen.
6. **Disabled steps** receive no new entries; in-flight tickets follow their
   bound version's rules.
7. **Membership is the only path** to org data for users; customer token is the
   only path for anonymous customers.

## 7. Open Domain Questions

- SUPER_ADMIN / platform-operator role — deferred (ADR-001); needed only if
  UnQU staff must administer tenants.
- Org creation bootstrap: who creates the first Organization and its first
  ORG_ADMIN? (Affects UNQU-203 register flow — decide then, not now.)
- Customer accounts vs. anonymous-only history (ADR-005 PROPOSED).
- Workflow templates shared across events (ADR-006 PROPOSED — deferred).
- Group tickets, ticket transfer between events — out of MVP.
