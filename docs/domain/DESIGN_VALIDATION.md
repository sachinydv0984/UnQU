# DESIGN_VALIDATION.md — UNQU-301

Cross-document consistency audit + readiness assessment. Performed against
the eight sibling docs in `docs/domain/` plus existing project docs.

## 1. Cross-document consistency audit

| Element | Docs compared | Result |
|---|---|---|
| Entity set | DOMAIN_OVERVIEW ↔ ENTITY_CATALOG ↔ DATABASE_DESIGN ↔ ER diagram | CONSISTENT — same 11 entities (3 implemented + 8 proposed), same ownership classes |
| Relationships | ENTITY_CATALOG ↔ ENTITY_RELATIONSHIPS ↔ DATABASE_DESIGN ↔ ER | CONSISTENT — cardinalities match; every child carries `organizationId` + immutable parent refs |
| Ownership | All docs ↔ SECURITY_GUIDELINES §3 ↔ ADR-001/010 | CONSISTENT — org-owned = server-set immutable `organizationId`; global = User/Organization root; system = Sequence; credential = Customer |
| Lifecycles | ENTITY_CATALOG ↔ WORKFLOW_LIFECYCLES ↔ BUSINESS_RULES | CONSISTENT — ticket/version/event/counter/assignment/membership states identical across docs; invalid transitions enumerated |
| Authorization | BUSINESS_RULES ↔ API_DESIGN ↔ SECURITY_GUIDELINES §2 ↔ permissions.ts | CONSISTENT — only existing 15 permissions referenced; object-level checks (operator↔counter) marked as service-layer additions at UNQU-507, not new permissions |
| Transactions | BUSINESS_RULES BR-X ↔ DATABASE_DESIGN txn table ↔ ADR-008 | CONSISTENT — multi-doc admin writes transactional; queue single-doc atomic pending A-02 |
| Roadmap | IMPLEMENTATION_ROADMAP ↔ MASTER_TASKS.md ↔ docs | CONSISTENT — real task IDs only; dependencies acyclic; blocked decisions listed |
| Requirements | REQUIREMENTS_TRACEABILITY ↔ all | CONSISTENT — every entity/rule cites REQ-*/ADR-*/DS-*; assumptions labeled, none presented as facts |

**Issues found & resolved during audit:**
- `DATABASE_SCHEMA.md` §6 stale line "Transactions: deferred per ADR-004" —
  contradicted ADR-008 (transactions implemented UNQU-203). **Fixed** in
  UNQU-301 doc pass (see AMBIGUITY_REGISTER A-08).
- `counterassignments` unique-active-grant index left as UNQU-505 decision —
  documented, not contradictory.
- No entities referenced-but-undefined; no undefined permissions; no
  contradictory delete policies (all org-owned use status flags, ProcessLog
  append-only).

## 23. Validation matrix

| ID | Criterion | Evidence | Status | Gap |
|---|---|---|---|---|
| V-01 | Business requirement coverage | Traceability matrix — all REQ-* mapped | PASS | — |
| V-02 | Evidence traceability | Every design element cites REQ/ADR/DS/impl | PASS | — |
| V-03 | Ambiguity resolution | 15-item register; high-impact items flagged OPEN/ASSUMPTION | PARTIAL | A-01/A-03/A-05/A-13 need owner confirm |
| V-04 | Entity completeness | Catalog covers all PRD capabilities; exclusions justified | PASS | — |
| V-05 | Relationship correctness | Cardinality + tenant rules verified vs §5 contract | PASS | — |
| V-06 | Aggregate boundaries | 9 roots justified by consistency units | PASS | — |
| V-07 | Tenant ownership | All org-owned docs carry server-set immutable orgId | PASS | — |
| V-08 | Authorization | Existing permission map only; object-level deferred correctly | PASS | operator↔counter lands UNQU-507 |
| V-09 | Lifecycle consistency | Machines match QUEUE_ENGINE §5 + new entity lifecycles | PASS | skipPolicy/noShow details open (A-06/A-07) |
| V-10 | Business invariants | 30 numbered rules, layers assigned | PASS | — |
| V-11 | MongoDB logical design | Collections, indexes justified by query patterns | PASS | traffic-based tuning deferred (no workload data) |
| V-12 | Transaction boundaries | Table maps ops→atomicity; A-02 explicitly open | PARTIAL | UNQU-411 decides log atomicity |
| V-13 | API/service boundaries | Logical ops→permission→scope→errors defined | PASS | route shapes finalized per task |
| V-14 | Failure handling | Edge cases enumerated in API_DESIGN + QUEUE_ENGINE §12 | PASS | — |
| V-15 | Scalability | Growth/retention documented; no premature infra | PASS | perf targets undefined (NFR-005) |
| V-16 | Cross-doc consistency | §1 audit — all consistent after A-08 fix | PASS | — |
| V-17 | Implementation feasibility | Maps to existing stack/patterns; no new deps proposed | PASS | — |
| V-18 | Testing readiness | Per-layer test plan inherited from TESTING_STRATEGY | PASS | — |

## 4. Implementation-readiness assessment

| Module | Classification | Reason |
|---|---|---|
| Events (UNQU-302) | READY | Schema + rules + API shape fully specified; no open decisions |
| Workflow core (UNQU-303/311/312) | CONDITIONALLY READY | Blocked on A-01 (embedding) + A-13 (one-active rule) confirmation |
| Workflow steps ops (304–310) | BLOCKED | Depends on 303 |
| Ticket issuance (401–403) | CONDITIONALLY READY | Needs events+published workflow; A-02 affects log atomicity only |
| Queue transitions (404–409) | BLOCKED | Needs tickets + counters (501–503) for call-next; skip semantics A-06 open |
| Counters/assignments (501–507) | READY (parallel) | Independent of workflow versioning; can start after events |
| Realtime (601–607) | BLOCKED | Needs queue events to broadcast |
| Customer UX (701–706) | CONDITIONALLY READY | Blocked on A-03 customer auth confirm |
| Analytics (801–806) | BLOCKED | Needs process logs at volume |

## 5. Readiness verdict

Design is **ready for owner review**. Two decisions are recommended for
confirmation before UNQU-303 starts: **A-01** (accept ADR-003 embedding) and
**A-13** (one-active-workflow-per-event rule). A-05 (org lifecycle actor) should
be answered before any org-suspension API is built. Everything else is either
verified, deferred with rationale, or scheduled to its owning task.
