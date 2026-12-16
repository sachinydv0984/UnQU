# BUSINESS_RULES.md — UNQU-301

Each rule: ID, statement, reason, entities, enforcement layer, failure
behavior, evidence. Layers: DB / SERVICE / AUTHZ / ENGINE / PROTOCOL.

## Tenant & identity (verified — implemented)

| ID | Rule | Layer | Evidence |
|---|---|---|---|
| BR-T01 | Every org-owned document carries `organizationId` set server-side from `req.tenant`; client values rejected | SERVICE+DB | UNQU-205/206, ADR-010 |
| BR-T02 | Ownership refs (`organizationId`, parent ids, `userId`) immutable after creation | DB (schema `immutable`) | UNQU-206, verified |
| BR-T03 | Access requires active Membership(status=active) + active Organization, re-verified per request | MIDDLEWARE | UNQU-205, tested |
| BR-T04 | No global privileges from org roles; permissions org-scoped, default-deny | AUTHZ | UNQU-205/207, tested |
| BR-T05 | Cross-tenant access → uniform 404 (non-enumerating); suspended org → 403 | MIDDLEWARE | UNQU-205/206, tested |
| BR-T06 | Last active ORG_ADMIN cannot be removed/demoted (transactional, `adminOpsVersion` guard) | SERVICE+DB txn | UNQU-203, tested |
| BR-T07 | User suspension blocks auth immediately (`status` + `authVersion` live check) | MIDDLEWARE | UNQU-204, tested |

## Events & workflows (proposed)

| ID | Rule | Layer | Evidence |
|---|---|---|---|
| BR-EVT-01 | `tokenPrefix` unique per org; format `[A-Z0-9]{2,8}` | DB unique + SERVICE | REQ-EV-002; proposal |
| BR-EVT-02 | Event archive requires zero non-terminal tickets (WAITING/CALLED/SERVING) | SERVICE | proposal — prevents stranded queues |
| BR-EVT-03 | Token issuance only for `status=active` events within active window | SERVICE | REQ-WF-012 spirit; proposal |
| BR-WF-01 | Published/Archived WorkflowVersions are immutable — any change = new DRAFT | DB+SERVICE | REQ-WF-007, ADR-003 |
| BR-WF-02 | Publish validation: ≥1 enabled step, all `estimatedDurationSec>0`, `counterIds` resolve to same-org Counters, positions total-ordered, step keys unique | SERVICE | REQ-WF-010 |
| BR-WF-03 | Exactly one ACTIVE version per workflow; publish flips `activeVersionId` in same transaction as version→PUBLISHED | SERVICE+DB txn | DS-10; DATABASE_SCHEMA §6 |
| BR-WF-04 | **Proposed (A-13):** at most one `active` Workflow per event at any time — issuance resolves the single active workflow | SERVICE | needs product confirm |
| BR-WF-05 | Workflow config changes audit-logged (who/when/what) via ProcessLog entries with `actorType=USER` | SERVICE | REQ-WF-011 |

## Queue engine (proposed)

| ID | Rule | Layer | Evidence |
|---|---|---|---|
| BR-Q-01 | Token = `<tokenPrefix>-<seq>`; seq from `sequences` atomic `$inc`; unique per event among non-terminal tickets | DB unique-partial + SERVICE | REQ-QM-001/002, QUEUE_ENGINE §3 |
| BR-Q-02 | Issue is idempotent via `Idempotency-Key` — retry returns same ticket | SERVICE | REQ-QM-009, UNQU-412 |
| BR-Q-03 | Ticket transitions only via validated state machine; invalid → `INVALID_TRANSITION` | ENGINE | REQ-QM-006 |
| BR-Q-04 | `call-next` claim is atomic conditional update `{_id,status:WAITING}→CALLED`; loser retries next candidate — never double-assign | DB atomic | REQ-QM-008, ADR-004, NFR-001 |
| BR-Q-05 | FIFO per step ordered by `(stepEnteredAt, sequence)`; position computed by indexed count — never stored | ENGINE | REQ-QM-003, DS-02 |
| BR-Q-06 | `workflowVersionId` immutable after issuance; engine resolves steps ONLY from bound version | DB immutable + ENGINE | REQ-WF-008/009, DS-04 |
| BR-Q-07 | Disabled steps receive no new entries; engine skips them when advancing | ENGINE | REQ-WF-005, QUEUE_ENGINE §6 |
| BR-Q-08 | Every transition writes ProcessLog in same logical operation (atomicity per A-02) | SERVICE+DB txn | REQ-QM-007, NFR-003 |
| BR-Q-09 | Terminal states DONE/CANCELLED final; SKIPPED leaves step queue per event `skipPolicy` | ENGINE | QUEUE_ENGINE §5, A-06 |
| BR-Q-10 | Staff queue ops require `queue:operate` AND active OperatorAssignment(user,counter) in same org — checked live per request | AUTHZ+SERVICE | REQ-QM-014, REQ-CO-005 — **IMPLEMENTED UNQU-507**: OPERATOR-only check inside op txn; ORG_ADMIN bypass; ticket ops resolve counter via latest `ticket.called` ProcessLog |
| BR-Q-11 | Counter availability derived from active ticket state — never a stored flag | ENGINE | DS-06, REQ-CO-004 — **IMPLEMENTED UNQU-506**: `counterAvailability()` = busy iff ∃ CALLED/SERVING ticket whose latest `ticket.called` log names the counter; exposed as `availability: idle|busy` on counter GET/list/my-counters |
| BR-Q-12 | Counter disable doesn't corrupt tickets: in-flight completes; new calls skip it | SERVICE | REQ-CO-006 |

## Staff & counters (proposed)

| ID | Rule | Layer | Evidence |
|---|---|---|---|
| BR-CO-01 | OperatorAssignment requires target user to hold active OPERATOR+ membership in same org at grant time | SERVICE | REQ-CO-003/005 |
| BR-CO-02 | Assignment revocation effective immediately (live check per request) | SERVICE | mirrors membership pattern |
| BR-CO-03 | Counter `code` unique `(eventId, code)` — org-facing, tenant-scoped | DB unique | DATABASE_SCHEMA §3 |
| BR-CO-04 | Counter serves only its assigned `stepKeys`; eligibility resolved against ticket's bound version at call time | ENGINE | REQ-CO-002, QUEUE_ENGINE §10 |

## Cross-cutting

| ID | Rule | Layer | Evidence |
|---|---|---|---|
| BR-X-01 | All multi-document admin writes (publish, assignment grant/revoke batches, org bootstrap) run in MongoDB transactions — replica set required | DB txn | ADR-008 |
| BR-X-02 | Queue transition single-doc updates need no transaction UNLESS ProcessLog atomicity gap proven (A-02, UNQU-411 decides) | DB | ADR-004 |
| BR-X-03 | Customer access = ticket-token credential scoped to event; no org data beyond ticket's own scope; customers never see other tenants' data | AUTHZ | REQ-IA-008, REQ-CX-*, ADR-005 — **IMPLEMENTED UNQU-705/606**: credential = `lookupToken` (32-byte random, per-ticket, unique index); display token `TKT-N` and ticketId are NOT lookup credentials (ticketId retained as legacy socket capability) |
| BR-X-04 | ProcessLog is append-only — no update/delete paths exist | DB+SERVICE | NFR-003, DS-05 |
| BR-X-05 | Aggregation pipelines (analytics, queue stats) must `$match` on `organizationId` first | SERVICE | DATABASE_SCHEMA §5, UNQU-206 pattern |
