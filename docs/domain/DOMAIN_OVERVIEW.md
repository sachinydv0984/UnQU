# DOMAIN_OVERVIEW.md — UnQU Domain Model (UNQU-301)

> **Status:** Design contract for Phase 3+. Entities marked IMPLEMENTED exist
> and are verified; all others are PROPOSED logical design — no application
> code exists for them. This document is the entry point; detail lives in the
> sibling files under `docs/domain/`.

## 1. Business problem

Organizations (colleges, hospitals, offices, banks) run customers through
multi-step service journeys — registration → verification → service counter —
with different steps, names, durations, and counters per occasion. UnQU lets
each organization **configure its own workflow** while a shared queue engine
handles tokens, FIFO sequencing, state transitions, counters, and real-time
dashboards — without hardcoding any workflow shape (AGENTS.md §6.3, REQ-WF-*).

## 2. Actors

| Actor | Identity | Access path |
|---|---|---|
| ORG_ADMIN | User + active Membership(role=ORG_ADMIN) | REST + sockets, org-scoped |
| OPERATOR | User + active Membership(role=OPERATOR) + OperatorAssignment | REST + sockets, counter-scoped |
| CUSTOMER | Anonymous token-holder (ADR-005 PROPOSED) or optional User | ticket-token credential only — never membership |
| SUPER_ADMIN | Does not exist (ADR-001 deferred) | — |

## 3. Domain boundaries

Modular monolith — domains are logical, not services:

| Domain | Responsibility | Entities | Status |
|---|---|---|---|
| Identity & Tenancy | Global users, orgs, memberships, authN/Z | User, Organization, Membership | IMPLEMENTED (UNQU-202–207) |
| Event Management | Per-org occasions customers queue for | Event | PROPOSED (UNQU-302) |
| Workflow Builder | Versioned step definitions per event | Workflow, WorkflowVersion (steps embedded), WorkflowStep (VO) | PROPOSED (UNQU-301→314) |
| Counter & Staffing | Physical/service points + operator grants | Counter, OperatorAssignment | PROPOSED (UNQU-501–507) |
| Queue Engine | Tokens, FIFO, transitions, audit | Ticket, ProcessLog, Sequence | PROPOSED (UNQU-401–414) |
| Customer Experience | Token issuance/tracking (token-as-credential) | Customer (credential, not a collection) | PROPOSED (UNQU-701–706) |
| Real-Time | Socket auth, rooms, broadcasts | (no new entities) | PROPOSED (UNQU-601–607) |
| Analytics | Metrics over process logs | (read models over ProcessLog/Ticket) | PROPOSED (UNQU-801–806) |

Core domain = Queue Engine + Workflow Builder (the differentiator). Supporting =
Identity/Tenancy (done), Event, Counter. Generic = ProcessLog (audit), Sequence.

## 4. Aggregate boundaries (justified, minimal)

| Aggregate root | Contains | Boundary rationale |
|---|---|---|
| Organization | (root only — everything else references it) | Tenant boundary itself |
| Membership | (leaf binding) | Authz atom; unique (userId, orgId) |
| Event | Workflow refs, Counter refs (by id, not embedded) | Lifecycle unit admins manage; children too numerous/independent to embed |
| Workflow | WorkflowVersion refs | Version chain is the consistency unit |
| WorkflowVersion | steps[] **embedded** (ADR-003 PROPOSED) | Immutable snapshot = ticket's whole journey in one doc |
| Counter | (leaf; served steps are keys, not refs) | Independent enable/disable lifecycle |
| OperatorAssignment | (leaf grant) | Revocable permission atom |
| Ticket | (leaf; currentStepKey is a string key into bound version) | Central queue atom; transitions are single-doc atomic |
| ProcessLog | (append-only leaf) | Audit trail, never mutated |

No aggregate was invented to look sophisticated — each boundary maps to a
transaction/consistency unit or an immutable snapshot.

## 5. Multi-tenancy (preserved, not redesigned)

Organization = tenant root (ADR-001 ACCEPTED). User = global. Membership =
user↔org binding with per-org role. Every org-owned entity carries
`organizationId` set server-side from `req.tenant` — never client input
(UNQU-205/206 verified). Ownership refs immutable where reparenting is
forbidden. Full rules: `ENTITY_RELATIONSHIPS.md` §4 + `DATABASE_DESIGN.md`.

## 6. Document map

| File | Contents |
|---|---|
| `REQUIREMENTS_TRACEABILITY.md` | REQ-ID → design → evidence |
| `AMBIGUITY_REGISTER.md` | Open questions, assumptions, conflicts |
| `ENTITY_CATALOG.md` | Per-entity fields, lifecycle, invariants, authz |
| `ENTITY_RELATIONSHIPS.md` | Cardinality, ownership, referential rules, ER diagram |
| `WORKFLOW_LIFECYCLES.md` | State machines (ticket, workflow version, event, membership) |
| `BUSINESS_RULES.md` | Numbered invariants with enforcement layer |
| `DATABASE_DESIGN.md` | Logical collections, indexes, embed-vs-ref decisions |
| `API_DESIGN.md` | Logical operations → permission → tenant scope → errors |
| `IMPLEMENTATION_ROADMAP.md` | Task-ID-mapped build sequence |
| `DESIGN_VALIDATION.md` | Consistency audit + readiness matrix |
