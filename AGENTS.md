# AGENTS.md — UnQU Permanent AI Development Rules

This file is the primary instruction document for all AI coding agents working on UnQU.
It defines what UnQU is, how agents must work, and the rules that must never be violated.

---

## 1. Project Identity

**UnQU** is a configurable, event-based queue management platform.

Its core purpose is to let administrators define **queue workflows through a UI** — which
processes a customer passes through, in what order, with what names, estimated durations,
and counters — and then run customers ("tickets") through those workflows, with
operators calling tokens at counters and customers watching live queue status.

**Intended users:**

- Organization administrators (define events and workflows).
- Counter operators (call/serve tokens).
- Customers (receive tokens and track their position).

**Major capabilities (planned):**

- Dynamic workflow builder (steps, order, timing, counters, enable/disable).
- Queue engine (token generation, FIFO positioning, state transitions, call/skip/recall/complete).
- Counter and operator management.
- Real-time dashboards via Socket.IO.
- Queue history, process logs, and analytics.
- Multi-organization (tenant) support — see DECISIONS.md, ADR-001.

**Intended architecture:** modular monolith — React + TypeScript + Vite frontend,
Node.js + Express + TypeScript backend, MongoDB + Mongoose, Socket.IO for real-time,
Zod validation, JWT + RBAC authentication. See `docs/SYSTEM_ARCHITECTURE.md`.

> **Current status:** As of 2026-12-05 the repository contains **no application code**.
> Everything described here is planned unless `CURRENT_STATE.md` says otherwise.
> Read `CURRENT_STATE.md` first — it is the single source of implementation truth.

---

## 2. Mandatory Reading Order

Before starting ANY development task, every agent must:

1. Read `AGENTS.md` (this file).
2. Read `CURRENT_STATE.md` — verified current implementation state.
3. Read `MASTER_TASKS.md` — backlog, dependencies, task statuses.
4. Read the relevant documents inside `docs/` for the area being changed.
5. Inspect the relevant existing implementation (source files, tests).
6. Inspect `git status` and recent `git log` before making changes.

Do not rely on previous conversation history. The repository must be self-sufficient.

---

## 3. Mandatory Development Workflow

Every development task follows this sequence:

1. **Understand the current state** — read CURRENT_STATE.md and relevant docs.
2. **Inspect the relevant implementation** — read the actual code you will touch.
3. **Identify the next available task** — from MASTER_TASKS.md, respecting dependencies.
4. **Explain why this task is next** — dependency readiness, logical ordering.
5. **Identify dependencies and acceptance criteria** — before writing code.
6. **Prepare an implementation plan** — files to touch, design approach.
7. **Implement the selected task** — minimal scope, existing conventions.
8. **Run relevant tests and verification** — use actual package.json scripts only.
9. **Fix issues introduced** — do not leave broken builds/tests.
10. **Update affected documentation** — docs/, DECISIONS.md if a decision was made.
11. **Update MASTER_TASKS.md** — status, evidence, verification notes.
12. **Update CURRENT_STATE.md** — reflect verified reality only.
13. **Produce a development report** — what changed, verification results, next task.

Do not skip steps to save time. If a step is impossible, document why.

---

## 4. Scope Control

- Implement **one logically complete task** at a time.
- No unrelated refactoring. No drive-by fixes.
- Do not implement future features without dependency justification.
- Do not change architecture without a documented decision in `docs/DECISIONS.md`.
- Do not introduce unnecessary dependencies (no Redis, Kafka, microservices, Docker
  unless a demonstrated requirement is documented).
- Minimize files touched. Preserve existing working functionality.
- If an architectural change is necessary, explain consequences and document it first.

---

## 5. Code Quality Rules

- Follow existing project conventions once code exists.
- Modular, reusable components; business logic outside presentation components.
- Controllers handle request/response only; reusable logic goes in services.
- Validate all incoming data (Zod on the backend).
- Consistent error handling and API response conventions (see docs/API_DOCUMENTATION.md).
- Avoid duplicated logic; meaningful names; avoid unnecessary abstractions.
- Maintain type safety (TypeScript strict where configured).
- No unexplained hardcoded business rules — workflow parameters come from configuration.
- No comments unless needed; no secrets or sensitive values in code or logs.

---

## 6. Queue Architecture Rules (Fundamental)

1. The **backend is the authoritative source** of queue state. Clients never decide transitions.
2. MongoDB stores persistent queue information.
3. Workflow definitions are **configuration, not code** — never hardcode example workflows.
4. All queue operations are validated server-side.
5. Token generation must prevent duplicate active tokens per ticket.
6. Queue assignment must be **concurrency-safe** (see docs/QUEUE_ENGINE.md § concurrency).
7. Workflow transitions must be validated against the ticket's workflow version.
8. Existing tickets must never be silently corrupted by workflow modifications —
   tickets bind to the workflow version under which they were created.
9. Processing timestamps must be recorded accurately (server time).
10. Real-time updates must respect authentication and authorization.
11. Customers/operators of one organization must never access another organization's data.
12. Queue history must remain auditable (append-only process logs where practical).

---

## 7. Change Control Rules

- Never force-push. Never reset or discard user changes. Never overwrite unrelated files.
- Never expose secrets, tokens, passwords, or API keys — in code, docs, logs, or reports.
- Never commit unless explicitly requested by the user.
- Never silently replace existing dependencies or change package versions.
- No large-scale restructuring without documented justification.
- Inspect `git status` before modifying files; preserve uncommitted user work.
- Explain potentially breaking changes before implementing them.
- `.env` files and secrets must never be committed; document variables in `.env.example` only.

---

## 8. Testing Rules

Every task must have verification appropriate to its scope:

| Change type | Required verification |
|---|---|
| Utility/pure logic | Unit tests |
| API endpoint | Integration tests (Supertest) |
| Database schema | Schema/persistence tests |
| Queue operation | State-transition AND concurrency tests |
| Frontend component | Component/interaction tests (RTL + Vitest) |
| Full workflow | End-to-end test (Playwright) |

A successful build alone is **insufficient** for business-logic verification.
Never mark a task COMPLETED_VERIFIED without passing relevant tests.

---

## 9. Documentation Rules

Update documentation whenever implementation changes affect: architecture, database
schemas, API contracts, queue behavior, authentication, configuration, dependencies,
deployment, or task status.

`CURRENT_STATE.md` must always reflect **verified reality** — never aspirational claims.
Use the status vocabulary from MASTER_TASKS.md and the evidence-based tables in
CURRENT_STATE.md (VERIFIED / IMPLEMENTED_UNVERIFIED / PARTIAL / NOT_IMPLEMENTED /
BLOCKED / DEFERRED / UNKNOWN).

## 10. Session Handoff Protocol

At the end of every development session:

1. Update `CURRENT_STATE.md` (state, tests run, next task, session handoff).
2. Update `MASTER_TASKS.md` (statuses, dependencies, evidence).
3. Record incomplete work, test failures, blockers, key implementation details.
4. Update `docs/DECISIONS.md` for any meaningful decision.
5. State the exact next recommended task and next required action.
6. Ensure the repo can be understood without this conversation.

Partial work must never be described as complete.
