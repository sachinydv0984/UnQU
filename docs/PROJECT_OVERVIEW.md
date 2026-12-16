# PROJECT_OVERVIEW.md — UnQU

> Status legend: **[PLANNED]** = designed, not implemented. Nothing in this document
> describes existing code — the repository currently contains documentation only
> (see CURRENT_STATE.md). Requirement IDs (REQ-*) link to MASTER_TASKS.md tasks.

---

## 1. Vision

UnQU is a **configurable, event-based queue management platform**. Administrators
define *what* a customer journey looks like — the sequence of processes, their names,
estimated durations, and the counters that serve them — through an application UI,
with **no source-code changes**. The same application then supports a college
registration event, a hospital outpatient flow, a government office, or a bank —
purely through configuration.

## 2. Problem Statement

Organizations running sequential customer service (registration → verification →
entry, consultation → billing → pharmacy, etc.) typically rely on paper tokens,
single-purpose token machines, or bespoke software. These either cannot express
multi-step workflows, cannot be reconfigured per event, or give customers and
operators no live visibility. UnQU replaces this with a **dynamic workflow builder
plus a configurable queue engine**.

## 3. Target Users

| Role | Description |
|---|---|
| Organization Administrator | Creates events, designs workflows, manages counters/operators, monitors queues. (REQ-ADM-*) |
| Counter Operator | Assigned to counter(s); calls, recalls, skips, and completes tokens. (REQ-OP-*) |
| Customer | Receives a token, tracks queue position and estimated wait in real time. (REQ-CUS-*) |
| Platform Owner (if multi-tenant) | Manages organizations/tenants. (Pending ADR-001) |

## 4. Example Use Cases (configuration, not code)

| Environment | Workflow example |
|---|---|
| College event | Registration → ID Card → Verification → Entry |
| Hospital | Registration → Consultation → Billing → Pharmacy |
| Government office | Document Verification → Approval → Payment → Collection |
| Bank | Token Generation → Document Verification → Service Processing |

These are **illustrations only** — they must never be hardcoded into the engine.

## 5. Product Boundaries

**In scope (planned):**

- Dynamic workflow builder (steps, ordering, timing, counters, enable/disable, versioning).
- Queue engine: token generation, FIFO positioning, state transitions, call/recall/skip/complete.
- Counter and operator management with permissions.
- Real-time customer and operator dashboards (Socket.IO).
- Queue history, process logs, and analytics/reporting.
- Multi-organization tenancy (pending ADR-001 acceptance).

**Out of scope (for now):**

- Payments, billing engines, appointment scheduling.
- Staff HR/payroll, inventory, CRM.
- Mobile native apps (responsive web only).
- Multi-region deployment, microservices, Kafka/Redis — no demonstrated requirement.

## 6. Key Differentiators

1. **Dynamic Workflow Builder** — workflows are data, not code. Steps can be added,
   removed, reordered, timed, and enabled/disabled per event.
2. **Configurable Queue Processing Engine** — a single engine executes any workflow;
   the workflow decides *what*, the engine decides *how customers move*.
3. **Workflow versioning** — tickets bind to the workflow version under which they
   were created; editing a live workflow cannot corrupt in-flight customer journeys.
4. **Tenant-aware real-time** — live dashboards scoped per organization/event with
   server-enforced isolation.

Separation rule (see AGENTS.md §6): the workflow layer and queue engine are
logically separate and must remain so.

## 7. Core Capabilities → Requirement IDs

| Capability | Req IDs | Tasks |
|---|---|---|
| Workflow configuration | REQ-WF-001..012 | UNQU-301–313 |
| Queue management | REQ-QM-001..014 | UNQU-401–414 |
| Counter/operator mgmt | REQ-CO-001..007 | UNQU-501–507 |
| Real-time updates | REQ-RT-001..005 | UNQU-601–607 |
| Customer experience | REQ-CX-001..006 | UNQU-701–706 |
| Analytics | REQ-AN-001..006 | UNQU-801–806 |
| Identity/RBAC/tenancy | REQ-IA-001..008 | UNQU-201–207 |

Full requirement text: `docs/PRODUCT_REQUIREMENTS.md`.

## 8. MVP Scope (proposed)

- Single deployment serving multiple organizations (pending ADR-001).
- One organization can define multiple events; each event has one active workflow version.
- Steps with names, order, estimated time, counter assignment, enable/disable.
- Token issuance, FIFO queue per step, call-next/complete/skip/recall.
- Operator counter view + customer live position dashboard.
- Process logs + basic queue history.
- JWT auth with admin/operator/customer roles.

Post-MVP: analytics depth, QR tokens, reports, advanced ETA, notifications.

## 9. Future Scope

Multi-region, SLA tracking, integrations (SMS/WhatsApp/paging), kiosk mode,
walk-in vs. pre-registered customers, advanced forecasting, white-labeling.

## 10. Current State

**Nothing is implemented.** This document describes the intended product.
Verified status: `CURRENT_STATE.md`. Backlog: `MASTER_TASKS.md`.
