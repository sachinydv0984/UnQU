# PRODUCT_REQUIREMENTS.md — UnQU

> All requirements below are **PLANNED** — no implementation exists yet
> (CURRENT_STATE.md). Each requirement has a stable ID for traceability to
> MASTER_TASKS.md and docs/. "MVP" marks proposed MVP scope.

---

## 1. User Roles

| Role | Description | MVP |
|---|---|---|
| `ORG_ADMIN` | Manages an organization's events, workflows, counters, operators | Yes |
| `OPERATOR` | Works a counter; calls/serves tokens for assigned steps | Yes |
| `CUSTOMER` | Receives and tracks a token | Yes |
| `SUPER_ADMIN` (proposed) | Cross-organization platform administration — only if multi-tenant SaaS (ADR-001) | Post-MVP |

## 2. Functional Requirements

### 2.1 Identity, Organization & Access (REQ-IA)

| ID | Requirement | Tasks |
|---|---|---|
| REQ-IA-001 | Users register/login with unique credentials; passwords hashed (bcrypt/argon2). | UNQU-202–204 |
| REQ-IA-002 | Sessions use short-lived JWT access tokens; refresh strategy documented. | UNQU-204 |
| REQ-IA-003 | Roles gate every privileged endpoint server-side. | UNQU-205, 207 |
| REQ-IA-004 | Organizations own events, workflows, counters, tickets. | UNQU-201, 302 |
| REQ-IA-005 | Every org-scoped query is tenant-filtered on the backend. | UNQU-206 |
| REQ-IA-006 | Cross-tenant reads/writes return 403/404 — never data. | UNQU-206, 907 |
| REQ-IA-007 | Socket connections authenticate and join only authorized rooms. | UNQU-602, 603 |
| REQ-IA-008 | Customers see only their own tickets/history. | UNQU-706 |

### 2.2 Event Management (REQ-EV)

| ID | Requirement | Tasks |
|---|---|---|
| REQ-EV-001 | Admin creates/edits/archives events within their organization. | UNQU-302 |
| REQ-EV-002 | Each event has operational parameters (e.g., active dates, token prefix). | UNQU-302 |
| REQ-EV-003 | Events are tenant-scoped; no cross-org visibility. | UNQU-206 |

### 2.3 Dynamic Workflow Builder (REQ-WF)

| ID | Requirement | Tasks |
|---|---|---|
| REQ-WF-001 | Admin can add workflow steps dynamically (name, no code change). | UNQU-304 |
| REQ-WF-002 | Admin can reorder steps; order is persisted and enforced. | UNQU-307 |
| REQ-WF-003 | Admin can edit step properties (name, estimated duration). | UNQU-305, 308 |
| REQ-WF-004 | Admin can remove steps (subject to active-ticket rules). | UNQU-306, 313 |
| REQ-WF-005 | Admin can enable/disable steps; disabled steps are skipped per defined rules. | UNQU-310 |
| REQ-WF-006 | Each step declares which counters may serve it. | UNQU-309, 503 |
| REQ-WF-007 | Workflows are versioned: published versions immutable; drafts editable. | UNQU-312 |
| REQ-WF-008 | A ticket binds to the workflow version active at issuance. | UNQU-312, 410 |
| REQ-WF-009 | Editing a workflow never silently alters journeys of active tickets. | UNQU-313, 906 |
| REQ-WF-010 | Server validates workflow configs (≥1 enabled step, positive durations, valid counters, acyclic order). | UNQU-311 |
| REQ-WF-011 | Workflow changes are audit-logged (who/when/what). | UNQU-414 |
| REQ-WF-012 | At least one active workflow version must exist before tokens can be issued for an event. | UNQU-311, 402 |

### 2.4 Queue Management (REQ-QM)

| ID | Requirement | Tasks |
|---|---|---|
| REQ-QM-001 | System generates unique human-readable tokens per event. | UNQU-402, 403 |
| REQ-QM-002 | Token generation prevents duplicates under concurrent requests. | UNQU-403, 411, 905 |
| REQ-QM-003 | Each ticket tracks position per workflow step (FIFO). | UNQU-404 |
| REQ-QM-004 | Tickets move through steps strictly per their bound workflow version. | UNQU-410 |
| REQ-QM-005 | Operators can call-next, recall, skip, and complete tokens on their counter. | UNQU-406–409, 507 |
| REQ-QM-006 | Queue transitions are a validated state machine; invalid transitions rejected. | UNQU-405 |
| REQ-QM-007 | Every transition records actor, timestamp, and counter (process log). | UNQU-414 |
| REQ-QM-008 | Call-next is concurrency-safe: two simultaneous calls never assign the same ticket. | UNQU-411, 905 |
| REQ-QM-009 | Retry-sensitive operations are idempotent. | UNQU-412 |
| REQ-QM-010 | Waiting time = now − step-entry timestamp; actual processing time = serve-start → completion. | UNQU-801 |
| REQ-QM-011 | Estimated wait derives from step estimated durations × queue depth ahead. | UNQU-704, 308 |
| REQ-QM-012 | Completed tickets remain queryable as history. | UNQU-413 |
| REQ-QM-013 | Queue state is authoritative on the backend; clients never mutate it directly. | UNQU-405, AGENTS §6 |
| REQ-QM-014 | Queue operations enforce operator↔counter↔step permissions. | UNQU-507, 205 |

### 2.5 Counter & Operator Management (REQ-CO)

| ID | Requirement | Tasks |
|---|---|---|
| REQ-CO-001 | Admin defines counters per event; counters can be enabled/disabled. | UNQU-501, 502 |
| REQ-CO-002 | Counters are assigned to workflow steps (which steps they serve). | UNQU-503 |
| REQ-CO-003 | Operators are users with operator role; assignable to counters. | UNQU-504, 505 |
| REQ-CO-004 | Counter availability (idle/busy) tracked and broadcast. | UNQU-506, 605 |
| REQ-CO-005 | An operator only sees/acts on counters they are assigned to. | UNQU-507 |
| REQ-CO-006 | Counter configuration changes do not corrupt active tickets. | UNQU-313 |
| REQ-CO-007 | All counter operations are audited via process logs. | UNQU-414 |

### 2.6 Real-Time (REQ-RT)

| ID | Requirement | Tasks |
|---|---|---|
| REQ-RT-001 | Queue changes broadcast to authorized dashboards in real time. | UNQU-604, 606 |
| REQ-RT-002 | Socket auth via JWT; rooms scoped to org/event/role. | UNQU-602, 603 |
| REQ-RT-003 | Customers receive only their ticket/event updates. | UNQU-606 |
| REQ-RT-004 | Counter state changes broadcast to operator views. | UNQU-605 |
| REQ-RT-005 | Reconnecting clients resynchronize via state snapshot. | UNQU-607 |

### 2.7 Customer Experience (REQ-CX)

| ID | Requirement | Tasks |
|---|---|---|
| REQ-CX-001 | Customer can obtain a token (UI; possibly QR in future). | UNQU-701 |
| REQ-CX-002 | Customer dashboard shows current step, queue position, status. | UNQU-702, 703 |
| REQ-CX-003 | Customer sees estimated waiting time. | UNQU-704 |
| REQ-CX-004 | Customer can retrieve ticket via secure lookup (e.g., QR/token code). | UNQU-705 |
| REQ-CX-005 | Customer can view own queue history. | UNQU-706 |
| REQ-CX-006 | Customer UI requires no login for basic tracking (token-as-credential) — design decision to confirm. | UNQU-701–706 |

### 2.8 Analytics (REQ-AN)

| ID | Requirement | Tasks |
|---|---|---|
| REQ-AN-001 | Actual processing time computed from process logs. | UNQU-801 |
| REQ-AN-002 | Average waiting time per event/step. | UNQU-802 |
| REQ-AN-003 | Counter performance metrics (throughput, avg service time). | UNQU-803 |
| REQ-AN-004 | Per-step bottleneck analytics. | UNQU-804 |
| REQ-AN-005 | Live queue statistics (waiting/serving/completed). | UNQU-805 |
| REQ-AN-006 | Exportable per-event reports. | UNQU-806 |

## 3. Non-Functional Requirements

| ID | Requirement |
|---|---|
| NFR-001 | **Correctness under concurrency** — no double-assignment, no lost updates (UNQU-411/905). |
| NFR-002 | **Tenant isolation** enforced server-side for REST and sockets (UNQU-206/603/907). |
| NFR-003 | **Auditability** — every queue transition and config change logged (UNQU-414). |
| NFR-004 | **Availability of reads** — dashboards degrade gracefully if socket drops (UNQU-607). |
| NFR-005 | **Performance** — queue ops p95 target to be defined once load profile known (UNQU-909). |
| NFR-006 | **Security** — no secrets in repo/logs; input validation everywhere; rate limiting on auth endpoints (SECURITY_GUIDELINES.md). |
| NFR-007 | **Maintainability** — modular monolith; business logic in services; typed contracts (TypeScript + Zod). |
| NFR-008 | **Data integrity** — referential checks, uniqueness constraints, no orphan tickets (DATABASE_SCHEMA.md). |

## 4. User Journeys (planned)

**Admin:** register org → create event → design workflow (add/reorder/time steps, assign counters) → publish version → create counters → assign operators → monitor.

**Operator:** login → see assigned counter → call-next → serve customer → complete/skip/recall → next.

**Customer:** obtain token → open tracking link/QR → watch position advance live → proceed when called.

## 5. Error Scenarios (planned)

| Scenario | Expected behavior |
|---|---|
| Double call-next (two operators, same step) | Exactly one ticket assigned; other gets next or empty (UNQU-411). |
| Workflow edited while tickets active | Active tickets continue on bound version; new tickets use new version (UNQU-313). |
| Step disabled with queued tickets | Defined skip/migration rule; never silently strand tickets (UNQU-310/313). |
| Counter disabled mid-service | Active ticket completes or is recalled per rule; no orphan state (UNQU-506/313). |
| Duplicate token request (retry/double-click) | Idempotent — same ticket returned, no duplicate (UNQU-412). |
| Unauthorized cross-tenant API/socket access | 403/404; no data leakage (UNQU-206/603). |
| Socket disconnect mid-queue | Client resyncs on reconnect (UNQU-607). |

## 6. Acceptance Criteria — MVP

1. Admin can build and publish a multi-step workflow entirely via UI/API. (REQ-WF-*)
2. Customer obtains a token; position advances FIFO per step. (REQ-QM-001/003/004)
3. Operator calls next on their counter; two simultaneous calls assign distinct tickets. (REQ-QM-005/008)
4. Completing final step marks ticket DONE and records full history. (REQ-QM-007/012)
5. Workflow edit does not alter journeys of already-issued tickets. (REQ-WF-009)
6. All of the above enforced per-organization; cross-tenant access denied. (REQ-IA-005/006)
7. Dashboards update in real time for authorized users only. (REQ-RT-*)

*Note: "via UI" implies frontend tasks in Phases 3–7; backend-first ordering per MASTER_TASKS.md.*
