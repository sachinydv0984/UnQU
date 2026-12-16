# GLOSSARY.md — UnQU

Canonical terminology. Use these terms consistently across code, docs, and UI.

| Term | Definition |
|---|---|
| **Organization** | A tenant — a college, hospital, government office, bank, or other entity using UnQU. Owns events, workflows, counters, tickets. (Pending ADR-001.) |
| **User** | An authenticated person (admin or operator). Customers may be anonymous token-holders (ADR-005). |
| **Membership** | A user's role within an organization (ORG_ADMIN, OPERATOR). |
| **Event** | A configured occasion customers queue for (e.g., "Convocation 2026", "OPD Monday"). Owns a workflow, counters, and tickets. |
| **Workflow** | The definition container for a customer journey within an event. |
| **Workflow Version** | An immutable published snapshot of a workflow's steps. Tickets bind to the version active at issuance. Lifecycle: DRAFT → PUBLISHED → ARCHIVED. |
| **Workflow Step** | One process in a journey (e.g., "ID Card"): name, order, estimated duration, enabled flag, served-by counters. Identified by stable `key` within a version. |
| **Ticket** | One customer's journey through one event's workflow. Carries token, current step, status, bound workflow version. The queue engine's central aggregate. |
| **Token** | The human-readable identifier of a ticket (e.g., `EVT-0042`), unique per event among active tickets. |
| **Queue** | The ordered set of tickets waiting at a workflow step, FIFO by `(stepEnteredAt, sequence)`. Position is computed, not stored. |
| **Queue Position** | A ticket's rank among WAITING tickets for its current step. Derived via count query. |
| **Counter** | A service point that calls and serves tickets; assigned to specific workflow steps and staffed by operators. |
| **Operator** | A user assigned to counter(s); performs call-next/recall/skip/complete. |
| **Operator Assignment** | The link authorizing an operator to work a counter (optionally time-bounded). |
| **Call-Next** | Atomic operation assigning the oldest eligible WAITING ticket to a counter. Concurrency-critical. |
| **Recall** | Returning a CALLED ticket to WAITING. |
| **Skip** | Removing a ticket from a step's queue per policy. |
| **Complete** | Finishing service at a counter: advances ticket to next enabled step or marks DONE. |
| **Serving** | State where an operator is actively serving a CALLED ticket. |
| **Processing Time** | Actual duration a ticket spent being served at a step (service start → completion). |
| **Estimated Processing Time** | Workflow step's configured expected duration (`estimatedDurationSec`). |
| **Waiting Time** | Actual elapsed time a ticket has waited at its current step (`now − stepEnteredAt`). |
| **Estimated Waiting Time** | Server-computed forecast of remaining wait (step durations × queue depth/capacity). |
| **Queue Transition** | Any validated status change of a ticket; always logged in ProcessLog. |
| **Process Log** | Append-only audit record of ticket transitions and queue actions (actor, action, timestamps). |
| **Queue History** | Queryable record of completed/cancelled tickets per event/customer. |
| **Tenant / Tenant Isolation** | Organization-level data boundary enforced server-side on REST and sockets. |
| **Idempotency Key** | Client-supplied key making retried mutations safe (no duplicate tickets/operations). |
| **Room (Socket.IO)** | Authorized broadcast channel scoped to org/event/counter/ticket. |

## Abbreviations

- **MERN** — MongoDB, Express, React, Node.js.
- **RBAC** — Role-Based Access Control.
- **JWT** — JSON Web Token.
- **ETA** — Estimated Time of Arrival/Waiting (context: waiting time).
- **FIFO** — First-In-First-Out.
- **ADR** — Architecture Decision Record (docs/DECISIONS.md).
