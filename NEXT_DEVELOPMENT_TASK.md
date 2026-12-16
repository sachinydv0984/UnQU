# NEXT_DEVELOPMENT_TASK.md — Implementation Specification

> **STATUS: IMPLEMENTED 2026-12-16 (UNQU-912, COMPLETED_VERIFIED).**
> Delivered exactly per spec: `lookupTicket` org guard (uniform 404), customer
> handshake `customerOrgId` + `orgIsActive` for both credentials, subscribe-time
> re-check, regression test in `publicTickets.test.ts` (31/31 targeted PASS).
> Residual documented: no force-disconnect of already-joined sockets.
> Retained below as the implementation record.

## Task

| Field | Value |
|---|---|
| **Proposed ID** | **UNQU-912** (new — no existing MASTER_TASKS row covers this; closest precedents: UNQU-908 SEC-NEW-1 fix class, UNQU-907 tenant-isolation suite). Do NOT duplicate UNQU-706/408 — different scope. |
| **Title** | Enforce organization-status check on customer-facing ticket surfaces |
| **Priority** | P1 (only confirmed open product defect; unblocked) |
| **Type** | Bug fix / security-consistency hardening |

## 1. Background and problem statement

UnQU supports suspending an organization (`Organization.status: 'suspended'`). Suspension
is enforced on staff paths: `tenantContext` rejects suspended orgs for REST, and the
Socket.IO gateway checks `orgIsActive()` for staff room subscriptions (SEC-NEW-1 fix,
UNQU-908). Public *issuance* also checks org status (`issuePublicTicket` → 404).

**Gap (verified 2026-12-16, finding F-1):** two customer read paths never re-check org
status, so a customer holding a valid `lookupToken` for a ticket issued *before*
suspension retains access after suspension:

1. `GET /api/v1/public/tickets/lookup?token=…` —
   `server/src/controllers/publicTicket.controller.ts`, `lookupTicket()` (lines ~199-209):
   resolves `Ticket.findOne({ lookupToken })` and returns the public DTO + queue info
   with no `Organization.status` check.
2. Customer Socket.IO handshake —
   `server/src/socket/gateway.ts` `io.use` (lines ~143-154): `auth.lookupToken` and
   legacy `auth.ticketId` paths bind `socket.data.customerTicketId` without checking the
   ticket's `organizationId → Organization.status`. A connected customer socket keeps
   receiving `ticket:*` room events (join + `ticket:sync`/`ticket:updated`) for a
   suspended org's ticket.

**Impact:** tenant-suspension is a security/admin control; its enforcement is currently
inconsistent — suspended tenants' customers keep live tracking and realtime updates.
Severity is low-medium (requires prior issuance + suspension; no new issuance possible),
but the fix is small and brings the customer surface to parity with staff surfaces.

## 2. Objective

After this task, a suspended organization's tickets are unreachable through **every**
customer-facing surface: public issuance (already), public lookup, and customer socket
handshake/room join. Behavior for active orgs must be unchanged.

## 3. Scope

**In scope:**

- `lookupTicket` in `server/src/controllers/publicTicket.controller.ts`: after resolving
  the ticket, load its `Organization.status` (single extra `findById`, or join via
  `Event.organizationId` — pick the cheaper correct path; ticket has `organizationId`).
  If org missing or `status !== 'active'` → uniform `404 TICKET_NOT_FOUND`
  (non-enumerating, same as existing miss path — do NOT introduce a distinct error).
- `attachSocketGateway` customer path in `server/src/socket/gateway.ts`: for both
  `auth.lookupToken` and legacy `auth.ticketId`, after resolving the ticket, verify
  `Organization.status === 'active'` for `ticket.organizationId`; otherwise
  `next(new Error('unauthorized'))` — identical to existing denial semantics.
- Consider whether an *already-connected* customer socket should be dropped on
  suspension: **out of scope** (no socket-kick mechanism exists; org suspension is rare
  and sessions are short-lived; document as accepted residual if not implemented).
  Reconnection/handshake enforcement is sufficient for this task — state this explicitly
  in code comments only if the codebase's comment style warrants it (match existing
  docstring style; no gratuitous comments).
- Regression tests (below).

**Out of scope:**

- Staff surfaces (already enforced).
- Public issuance path (already enforced — verify only).
- `lookupToken` hashing at rest (SEC-1, accepted risk), legacy `auth.ticketId` removal
  (SEC-3, accepted risk), rate-limit store, ProcessLog retention.
- Any API contract change, schema change, or migration. **No new dependencies.**
- Cancel/reinstate endpoints, customer history, skip — separate decision-blocked tasks.

## 4. Dependencies

- None blocking. Builds on existing models (`Ticket`, `Organization`) and the
  `orgIsActive` helper pattern already in `gateway.ts` (line ~44).
- Related evidence: `docs/SECURITY_AUDIT.md` (SEC-NEW-1 precedent),
  `server/tests/securityAudit.test.ts` (adversarial suite to extend or mirror),
  `server/tests/publicTickets.test.ts`, `server/tests/realtime.test.ts`.

## 5. Technical requirements

1. **Uniform denial:** suspended/missing org → `404 TICKET_NOT_FOUND` on lookup;
   `unauthorized` connect_error on socket. Never reveal suspension state or ticket
   existence differently from a nonexistent credential.
2. **Performance:** at most one additional indexed `Organization.findById` per lookup /
   per handshake — negligible; do not add per-event or N+1 lookups. Reuse the existing
   `orgIsActive`-style select('status').lean() pattern.
3. **Consistency:** match the semantics chosen for SEC-NEW-1 — check at handshake/subscribe
   time, not continuously.
4. **Type safety:** strict TS; no `any`; follow existing controller/service style
   (controllers stay thin; this is a guard, not business logic — inline in controller /
   gateway is consistent with existing `orgIsActive` usage).
5. **Docs:** update `DEFECT_REGISTER.md` (if a row is added for F-1) or record the fix in
   the session report; update `CURRENT_STATE.md`/`MASTER_TASKS.md` per workflow rules.

## 6. Expected affected modules

| File | Change |
|---|---|
| `server/src/controllers/publicTicket.controller.ts` | org-status guard in `lookupTicket` |
| `server/src/socket/gateway.ts` | org-status guard in customer handshake branch |
| `server/tests/publicTickets.test.ts` (or new) | suspended-org lookup → 404 test |
| `server/tests/realtime.test.ts` or `securityAudit.test.ts` | suspended-org customer socket rejection test(s) for both `lookupToken` and `ticketId` paths |

No client changes expected (client already handles 404/unauthorized).

## 7. Security considerations

- This **improves** tenant isolation; it is a defensive fix.
- Preserve non-enumeration: identical 404 for missing ticket vs suspended org.
- Do not log lookupToken values or ticket ids beyond existing logger conventions.
- Socket denial must not leak *why* (same `unauthorized` error for all failures — already
  the pattern; keep it).

## 8. Regression considerations

- Active-org customer lookup/track/sockets must be unaffected (covered by existing
  `publicTickets`, `realtime`, and E2E `queue-journey` tests — all must stay green).
- Issued-ticket socket `ticket:sync` flow unchanged for active orgs.
- No schema/index/API changes → no migration, no breaking change.

## 9. Acceptance criteria

- [ ] `GET /public/tickets/lookup` returns `404 TICKET_NOT_FOUND` when the ticket's org is
      `suspended` (and when org is missing), identical body shape to a bad token.
- [ ] Customer socket handshake with valid `lookupToken` is rejected (`connect_error`)
      when the ticket's org is suspended.
- [ ] Same rejection for legacy `auth.ticketId` path.
- [ ] Active-org lookup and customer socket flows unchanged (existing tests green).
- [ ] Staff JWT socket path and staff REST paths unchanged.
- [ ] No new dependencies; typecheck + build clean.

## 10. Required tests

- Server integration (Supertest): suspended org → lookup 404; missing-org edge if
  constructible; active org → 200 (already covered).
- Socket test (socket.io-client against test server, pattern from `realtime.test.ts`):
  `lookupToken` and `ticketId` handshakes rejected post-suspension; accepted pre-suspension
  baseline.
- Full `npx vitest run` green; client suite untouched but run for completeness;
  `npm run typecheck` and `npm run build` clean.

## 11. Definition of Done

- Code + tests merged into working tree; all suites green (server 472+new, client 42,
  E2E 14 if run).
- `CURRENT_STATE.md` updated (feature row / known-issues), `MASTER_TASKS.md` row added or
  updated with evidence, session handoff notes per AGENTS.md §10.
- `DEFECT_REGISTER.md` §2 suspected-risk #1 resolved or re-classified with evidence.
- No commits made (per AGENTS.md §7 — commit only on explicit user request).
