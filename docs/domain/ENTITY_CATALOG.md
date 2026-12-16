# ENTITY_CATALOG.md — UNQU-301

Status legend: **IMPLEMENTED** = code+tests exist · **PROPOSED** = design only.
Ownership: GLOBAL / ORG-OWNED (`organizationId` required, server-set) /
SYSTEM (internal counter) / CREDENTIAL (no collection).

---

## Implemented entities (verified — UNQU-202/203/206)

### Organization — GLOBAL ROOT — IMPLEMENTED
Tenant boundary. Fields: `name`, `slug` (immutable, globally unique, reserved-checked), `status` (`active|suspended`), `settings`, `adminOpsVersion` (internal), timestamps. Lifecycle: created atomically with first ORG_ADMIN membership → `active` → `suspended` (no delete, slug retained). Invariants: slug immutable; suspended org denies all member access (tenantContext 403). Authz: creation via register/bootstrap only; read `org:read`, update `org:manage` (ORG_ADMIN).

### User — GLOBAL — IMPLEMENTED
Person who authenticates. Fields: `name`, `email` (normalized, unique), `passwordHash` (select:false, stripped), `status` (`active|suspended`), `authVersion` (JWT invalidation counter), timestamps. No org/role fields by design. Lifecycle: register → active → suspended (blocks auth + tokens). Authz: global identity only; org rights come solely from Membership.

### Membership — ORG-OWNED BINDING — IMPLEMENTED
User↔org role binding. Fields: `userId` (immutable), `organizationId` (immutable), `role` (`ORG_ADMIN|OPERATOR`), `status` (`invited|active|removed`), `invitedBy`/`invitedAt`, timestamps. Unique `(userId, organizationId)`. Lifecycle: `invited → active → removed` (reinvite reuses record). Invariants: only `active` grants access; last-active-ORG_ADMIN cannot be removed/demoted (transactional, `adminOpsVersion` guard); actor must be active ORG_ADMIN of active org. Authz: `member:read`/`member:manage` (admin-only today).

---

## Proposed entities

### Event — ORG-OWNED — PROPOSED (UNQU-302)
**Purpose:** a configured occasion customers queue for (e.g. "Fall Registration 2026").
**Fields:** `organizationId` (req, immutable), `name`, `description?`, `status` (`draft|active|archived`, default `draft`), `tokenPrefix` (short uppercase code, default from org settings), `activeFrom`/`activeUntil` (optional window), `settings` (Mixed: e.g. `skipPolicy`, `noShowTimeoutSec` — see A-06/A-07), timestamps.
**Lifecycle:** `draft → active → archived`; `active → draft` allowed only if no tickets? — **rule proposal:** archiving requires no WAITING/CALLED/SERVING tickets (see BUSINESS_RULES BR-EVT-02).
**Invariants:** `organizationId` server-set; `tokenPrefix` unique per org (tenant-scoped uniqueness); only `active` events accept token issuance.
**Authz:** `event:read` (any member), `event:manage` (ORG_ADMIN).
**Evidence:** REQ-EV-001/002/003; DOMAIN_MODEL §2.

### Workflow — ORG-OWNED — PROPOSED (UNQU-303)
**Purpose:** definition container for a customer journey within an event.
**Fields:** `organizationId` (req, immutable, denormalized), `eventId` (req ref → Event, immutable), `name`, `status` (`draft|active|archived`), `activeVersionId` (soft pointer, see DS-10), timestamps.
**Lifecycle:** `draft → active → archived`.
**Invariants:** `eventId` must resolve to same-org Event (cross-tenant ref rejected); `activeVersionId` consistency maintained transactionally at publish.
**Authz:** `workflow:read`/`workflow:manage`.
**Evidence:** REQ-WF-007/012; DOMAIN_MODEL §2; A-13 (one-active-workflow rule proposed).

### WorkflowVersion — ORG-OWNED — PROPOSED (UNQU-311/312)
**Purpose:** immutable published snapshot of a workflow's steps.
**Fields:** `organizationId` (req, immutable denormalized), `workflowId` (req ref, immutable), `versionNumber` (int ≥1), `status` (`DRAFT|PUBLISHED|ARCHIVED`), `publishedAt`/`publishedBy` (userId), `steps[]` **embedded** (ADR-003): `{key, name, position, estimatedDurationSec, enabled, counterIds[]}`, timestamps.
**Lifecycle:** `DRAFT → PUBLISHED → ARCHIVED`; rollback = service re-points `activeVersionId` to an older PUBLISHED version (no state change on the version itself).
**Invariants:** PUBLISHED/ARCHIVED versions never mutate (schema-level + service guard); exactly one ACTIVE version per workflow at a time; `steps` total-ordered by `position`, unique `key` within version; ≥1 enabled step + positive durations + valid counter refs at publish (REQ-WF-010); unique `(workflowId, versionNumber)`.
**Authz:** `workflow:manage` for draft create/edit/publish.
**Evidence:** REQ-WF-007/008/010/012; QUEUE_ENGINE §6/§10; A-01.

### WorkflowStep — VALUE OBJECT (embedded) — PROPOSED
Not a collection. Attributes: `key` (stable slug/uuid — names editable in drafts, keys are the reference), `name`, `position` (int, total order), `estimatedDurationSec` (>0), `enabled` (bool), `counterIds[]` (refs to same-org Counters — validated at publish). Invariants: ticket occupies exactly one step; disabled steps receive no new entries (engine skips on advance).
**Evidence:** DOMAIN_MODEL §2; QUEUE_ENGINE §2.

### Counter — ORG-OWNED — **MODEL IMPLEMENTED (UNQU-501)**; CRUD API UNQU-502
**Purpose:** a service point (desk/window) that calls tokens.
**Fields:** `organizationId` (req, immutable), `eventId` (req ref, immutable), `name`, `code` (org-facing, unique per event), `status` (`active|disabled`), `stepKeys[]` (step keys it may serve — resolved against versions at runtime), timestamps.
**Lifecycle:** `active ⇄ disabled` (disable does not corrupt active tickets — REQ-CO-006).
**Invariants:** `code` unique `(eventId, code)`; serves only steps it's assigned (REQ-CO-002); **availability is derived, never stored** (DS-06).
**Authz:** `counter:read`/`counter:manage` (admin); operators see only assigned counters (REQ-CO-005 — object-level check at service).
**Evidence:** REQ-CO-001/002/004/006; DOMAIN_MODEL §2.

### OperatorAssignment — ORG-OWNED — PROPOSED (UNQU-505)
**Purpose:** grant "user X may operate counter Y".
**Fields:** `organizationId` (req, immutable), `counterId` (req ref, immutable), `userId` (req ref → User, immutable), `assignedBy` (userId), `assignedAt`, optional `validFrom`/`validUntil`, `status` (`active|removed`), timestamps.
**Lifecycle:** `active → removed` (revoke immediate; re-assign creates new or reactivates — decide at UNQU-505, recommend reuse like Membership).
**Invariants:** user must hold active OPERATOR-or-higher membership in same org at assignment time; revocation effective next request (live DB check, same pattern as membership).
**Authz:** `assignment:manage` (ORG_ADMIN); operators read own assignments implicitly.
**Evidence:** REQ-CO-003/005; REQ-QM-014; DOMAIN_MODEL §2.

### Ticket — ORG-OWNED — PROPOSED (UNQU-401–412) — CENTRAL AGGREGATE
**Purpose:** one customer's place in an event's queue.
**Fields:** `organizationId` (req, immutable), `eventId` (req ref, immutable), `token` (human-readable `<PREFIX>-<SEQ>`), `sequence` (int, per-event monotonic), `workflowVersionId` (req ref, **immutable pin**), `customerUserId`? / `customerRef`? (optional), `status` (see lifecycle), `currentStepKey` (string key into bound version), `stepEnteredAt`, `issuedAt`, `servingStartedAt`? (recommended explicit — QUEUE_ENGINE §7), `completedAt`?, timestamps.
**Lifecycle:** `ISSUED→WAITING→CALLED→SERVING→…→DONE|CANCELLED|SKIPPED` — full machine in WORKFLOW_LIFECYCLES.md.
**Invariants:** token unique per event among non-terminal tickets; `workflowVersionId` never changes; transitions server-side only via validated state machine; FIFO per step = `(stepEnteredAt, sequence)`; terminal states final; position **computed** not stored (DS-02).
**Authz:** staff ops `queue:operate` + OperatorAssignment on the acting counter; customer reads via ticket-token credential (UNQU-705), `ticket:read` for staff views.
**Evidence:** REQ-QM-001..014; QUEUE_ENGINE §3–§9.

### ProcessLog — ORG-OWNED, APPEND-ONLY — PROPOSED (UNQU-414)
**Purpose:** audit trail of every ticket transition + config change.
**Fields:** `organizationId` (req, immutable), `ticketId`? (nullable for non-ticket events like workflow publish), `eventId`?, `workflowId`?/`versionId`? (for config-change entries — REQ-WF-011), `stepKey`?, `fromStatus`?→`toStatus`?, `action`, `actorType` (`USER|SYSTEM|CUSTOMER`), `actorId`?, `counterId`?, `occurredAt` (server time), `metadata`?, timestamps.
**Invariants:** append-only — never updated/deleted by app flows; every queue transition writes one entry in the same logical operation (atomicity per A-02).
**Authz:** written by services only; read `analytics:read`/audit views (ORG_ADMIN).
**Evidence:** REQ-QM-007, REQ-WF-011, REQ-CO-007, NFR-003.

### Sequence — SYSTEM — PROPOSED (UNQU-403)
**Purpose:** atomic per-event counters (token sequence).
**Fields:** `_id` = `"event:<eventId>:token"` (key embeds tenant-scoped parent — DS-09), `value` (Long), timestamps.
**Invariants:** incremented only via atomic `findOneAndUpdate $inc`; caller must resolve event inside tenant context first.
**Evidence:** QUEUE_ENGINE §3; DATABASE_SCHEMA §3.

### Customer — CREDENTIAL, NOT A COLLECTION — PROPOSED (UNQU-701–706)
Anonymous service recipient = holder of unguessable ticket token scoped to
event (ADR-005). Optional link to a User via `Ticket.customerUserId` for
registered customers (no membership required). No `customers` collection in
MVP — history privacy relies on token secrecy (documented trade-off).

---

## Value objects / domain services

- **WorkflowStep** — embedded VO (above).
- **Queue position** — computed value (`count` query), never persisted.
- **Domain services (justified):** `queue.service` (transitions, call-next),
  `workflow.service` (draft/publish/validate), `ticket.service` (issue/track).
  Thin — most logic is model constraints + scoped queries; no framework.

## Explicitly NOT entities (with reason)

| Candidate | Why excluded |
|---|---|
| Customer (collection) | Token-as-credential MVP (ADR-005); revisit if accounts needed |
| Notification | No requirement exists (REQ-* has none) |
| AuditLog separate from ProcessLog | ProcessLog covers config+queue audit (REQ-WF-011/CO-007) |
| Queue/WaitingRoom as entity | Queue state = derived from Tickets; no separate state to store |
| Service/Category | No requirement; steps already categorize the journey |
| Shift/Schedule | No requirement |
