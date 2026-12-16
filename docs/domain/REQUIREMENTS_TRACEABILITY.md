# REQUIREMENTS_TRACEABILITY.md — UNQU-301

Every design element traces to a verified source. IDs are the official
`REQ-*`/`NFR-*` identifiers from `docs/PRODUCT_REQUIREMENTS.md`; `DS-*` are
design references for decisions without a REQ ID. Nothing below is invented.

| Req ID | Requirement / Decision | Evidence | Proposed Design | Status |
|---|---|---|---|---|
| REQ-IA-001..008 | Identity, org ownership, tenant filtering, socket auth | PRODUCT_REQUIREMENTS §2.1; implemented UNQU-202–207 | User/Organization/Membership as built; `req.tenant` chain | VERIFIED (implemented) |
| REQ-EV-001/002/003 | Event CRUD, params (dates, token prefix), tenant scope | PRD §2.2 | `events` collection, org-owned, `event:manage`/`event:read` | PROPOSED (UNQU-302) |
| REQ-WF-001..012 | Dynamic steps, reorder, edit, remove, enable/disable, counter assignment, versioning, immutability, pinning, audit, ≥1 active version | PRD §2.3; QUEUE_ENGINE §6/§10 | Workflow + immutable WorkflowVersion w/ embedded steps; publish/activate flow | PROPOSED (UNQU-303–314) |
| REQ-QM-001..014 | Tokens, FIFO, state machine, call/skip/recall/complete, concurrency, idempotency, timing, history, backend authority, operator↔counter↔step authz | PRD §2.4; QUEUE_ENGINE §3–§9 | Ticket + ProcessLog + Sequence; atomic conditional updates | PROPOSED (UNQU-401–414) |
| REQ-CO-001..007 | Counters per event, step assignment, operator grants, availability derived, scoped visibility, no ticket corruption, audit | PRD §2.5 | Counter + OperatorAssignment collections | PROPOSED (UNQU-501–507) |
| REQ-RT-001..005 | Real-time broadcasts, JWT socket auth, per-scope rooms, resync | PRD §2.6; ADR-007 | Rooms `org|event|counter:<orgId>:…`; post-commit emits only | PROPOSED (UNQU-601–607) |
| REQ-CX-001..006 | Token obtain/track, position, ETA, secure lookup, history, no-login | PRD §2.7; ADR-005 PROPOSED | Customer = ticket-token credential; no Customer collection in MVP | PROPOSED (UNQU-701–706) |
| REQ-AN-001..006 | Metrics from process logs, wait/service times, bottlenecks, live stats, export | PRD §2.8 | Read models/aggregations over ProcessLog+Ticket, tenant-filtered | PROPOSED (UNQU-801–806) |
| NFR-001..008 | Concurrency, isolation, auditability, read availability, perf, security, maintainability, integrity | PRD §3 | Atomic updates, tenant filters everywhere, append-only logs, Zod+envelope | DESIGN CONSTRAINT |
| ADR-001 | Shared DB, `organizationId` scoping, membership roles | DECISIONS.md ACCEPTED | Preserved verbatim — all org-owned docs carry `organizationId` | VERIFIED |
| ADR-003 | Steps embedded in WorkflowVersion | DECISIONS.md PROPOSED | Adopted in design; needs ACCEPTED at UNQU-303 | ASSUMPTION→confirm |
| ADR-004 | Atomic conditional updates for queue concurrency | DECISIONS.md PROPOSED | Adopted for ticket transitions; transactions already used for admin ops (ADR-008) | ASSUMPTION→confirm |
| ADR-005 | Token-as-credential, no customer accounts MVP | DECISIONS.md PROPOSED | Customer is not a collection; `Ticket.customerUserId` optional link | ASSUMPTION→confirm |
| ADR-006 | Per-event workflows only; no templates MVP | DECISIONS.md PROPOSED | `eventId` required on Workflow (not nullable) for MVP | ASSUMPTION→confirm |
| ADR-007 | Tenant resolution + room naming | DECISIONS.md (REST part implemented UNQU-205) | `req.tenant` verified; socket portion lands UNQU-602/603 | PARTIAL |
| ADR-008 | MongoDB transactions for multi-doc admin ops | DECISIONS.md ACCEPTED | Reused for publish-activate, assignment changes where multi-doc | VERIFIED |
| ADR-009 | Bearer JWT, `authVersion` invalidation, in-memory rate limits | DECISIONS.md ACCEPTED | Unchanged | VERIFIED |
| ADR-010 | Member API surface + immutable ownership refs | DECISIONS.md ACCEPTED | Pattern extended to all new org-owned entities | VERIFIED |
| DS-01 | `organizationId` denormalized on every org-owned doc incl. deep children | DATABASE_SCHEMA §1/§5; UNQU-201 | tickets/workflowversions/counters carry it directly | DESIGN RULE |
| DS-02 | Position computed by indexed count, never stored | QUEUE_ENGINE §4 | No `position` field on Ticket | DESIGN RULE |
| DS-03 | Token format `<PREFIX>-<SEQ>` per event via `sequences` `$inc` | QUEUE_ENGINE §3; DATABASE_SCHEMA §3 | `sequences` system collection | DESIGN RULE |
| DS-04 | Ticket pins `workflowVersionId` at issuance; engine resolves steps from bound version only | QUEUE_ENGINE §6/§10; REQ-WF-008/009 | Immutable pin; no "current version" lookups for tickets | DESIGN RULE |
| DS-05 | ProcessLog append-only; every transition logged same logical op | QUEUE_ENGINE §5; REQ-QM-007; NFR-003 | Separate collection, never updated | DESIGN RULE |
| DS-06 | Counter availability derived from active ticket, never stored flag | DOMAIN_MODEL §2 Counter | No `busy` field; computed at read | DESIGN RULE |
| DS-07 | No Customer collection MVP — credential = unguessable token scoped to event | ADR-005; DOMAIN_MODEL §2 | `customerRef`/`customerUserId` optional fields on Ticket | ASSUMPTION |
| DS-08 | WorkflowStep embedded in WorkflowVersion, not a collection | ADR-003; QUEUE_ENGINE §2 | `steps[]` subdocument array | ASSUMPTION→confirm |
| DS-09 | Sequence keys embed event id; no separate orgId | DATABASE_SCHEMA §3 | `_id = "event:<eventId>:token"` | DESIGN RULE |
| DS-10 | `activeVersionId` soft pointer kept consistent with version status in same transaction | DATABASE_SCHEMA §6 | Publish = txn: version→PUBLISHED + workflow.activeVersionId | DESIGN RULE |
