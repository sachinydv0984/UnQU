# ENTITY_RELATIONSHIPS.md — UNQU-301

## 1. Logical ER diagram

```mermaid
erDiagram
    ORGANIZATION ||--o{ MEMBERSHIP : "has (user↔org+role)"
    USER ||--o{ MEMBERSHIP : "has"
    ORGANIZATION ||--o{ EVENT : "owns"
    EVENT ||--o{ WORKFLOW : "has"
    WORKFLOW ||--o{ WORKFLOWVERSION : "versions (1 active)"
    WORKFLOWVERSION ||--o{ WORKFLOWSTEP : "embeds (VO)"
    EVENT ||--o{ COUNTER : "has"
    WORKFLOWVERSION ||--o{ TICKET : "bound to (immutable pin)"
    EVENT ||--o{ TICKET : "issues"
    COUNTER ||--o{ OPERATORASSIGNMENT : "staffed by"
    USER ||--o{ OPERATORASSIGNMENT : "operates"
    TICKET ||--o{ PROCESSLOG : "audit trail"
    EVENT ||--o{ SEQUENCE : "key-scoped counter"
```

## 2. Relationship specification

| Parent | Child | Type | Cardinality | Required | Ownership | Reference strategy | Tenant consistency | Delete behavior |
|---|---|---|---|---|---|---|---|---|
| Organization | Membership | 1:N | many | yes | org-owned | `organizationId` field | same doc | `removed` status, never hard delete |
| User | Membership | 1:N | many | yes | binding | `userId` field | user is global — no tenant check needed on user side | same |
| Organization | Event | 1:N | many | yes | org-owned | `organizationId` field | denormalized on child | `archived` status |
| Event | Workflow | 1:N | many | yes | org-owned | `eventId` + denormalized `organizationId` | parent org verified at write | `archived` |
| Workflow | WorkflowVersion | 1:N | many | yes | org-owned | `workflowId` + denorm `organizationId` | same | `ARCHIVED`; PUBLISHED immutable |
| WorkflowVersion | WorkflowStep | 1:N | many | embedded | same doc | `steps[]` array | inherits doc's orgId | dies with version |
| Event | Counter | 1:N | many | yes | org-owned | `eventId` + denorm `organizationId` | same | `disabled` status |
| Counter | OperatorAssignment | 1:N | many | yes | org-owned | `counterId` + denorm `organizationId` | same | `removed` status |
| User | OperatorAssignment | 1:N | many | yes | org-owned | `userId` (global ref) | user must hold same-org membership at grant time | `removed` |
| Event | Ticket | 1:N | many | yes | org-owned | `eventId` + denorm `organizationId` | same | terminal status; retention UNQU-910 |
| WorkflowVersion | Ticket | 1:N | many | yes (pin) | org-owned | `workflowVersionId` immutable | version's orgId must equal ticket's at issue | n/a — pin never changes |
| Ticket | ProcessLog | 1:N | many | yes | org-owned | `ticketId` + denorm `organizationId` | same | append-only, never deleted |
| Event | Sequence | 1:1(key) | one per kind | yes | system | `_id` embeds eventId | caller resolves event in tenant ctx first | monotonic, never reset |

## 3. Referential integrity rules

MongoDB has no FK enforcement — all enforced in services (established pattern,
UNQU-203/206):

1. Every child write verifies parent exists AND `parent.organizationId ===
   req.tenant.organizationId` before insert — the scoped parent lookup IS the
   authorization check (IDOR defense, SYSTEM_ARCHITECTURE §4.1).
2. `organizationId` on every org-owned doc is set server-side from
   `req.tenant` — client values rejected/ignored (UNQU-205 verified).
3. Ownership refs (`organizationId`, `eventId`, `workflowId`, `counterId`,
   `userId`, `workflowVersionId`) are **immutable** once set — precedent:
   `memberships` (UNQU-206). Reparenting is forbidden; there is no move op.
4. Cross-tenant references are structurally rejected: a doc can only reference
   parents resolved inside its own tenant context.
5. `populate`/joins are never treated as proof of existence or authorization.
6. Unique constraints are tenant-aware: org-facing identifiers unique *within*
   scope (`(eventId, token)`, `(eventId, code)`, `(workflowId, versionNumber)`);
   platform-facing identifiers globally unique (`users.email`,
   `organizations.slug`) — per DATABASE_SCHEMA §1 rule.

## 4. Tenant consistency invariants (cross-entity)

1. **Denormalized orgId never drifts:** no document ever changes
   `organizationId`; children are created only inside verified tenant context.
2. **Ticket pin consistency:** `ticket.workflowVersionId`'s version belongs to
   the same org AND to a workflow of `ticket.eventId` — verified at issuance.
3. **Counter↔step consistency:** counter's `stepKeys` must exist in the
   version(s) it serves; engine resolves eligibility at call time from the
   ticket's bound version (QUEUE_ENGINE §10).
4. **Assignment consistency:** OperatorAssignment requires active same-org
   membership of the user at grant time; revocation checked live per request.
5. **Version-pointer consistency:** `workflow.activeVersionId` points only to
   a PUBLISHED version of that workflow — maintained in the publish transaction.
