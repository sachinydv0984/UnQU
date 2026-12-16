# Production Readiness — UNQU-910

Date: 2026-12-10 · **Re-verified 2026-12-13** (all suites re-run green:
server 460/460, client 38/38, Playwright 14/14, typecheck+build clean
both, `db:indexes --check` 24/24 equivalent on live dev DB exit 0,
`npm audit` re-run both workspaces, independent logical
export→drop→reimport restore check PASS on live rs0) · Status basis:
executed verification on local production-like infrastructure (real
MongoDB 9.0.8 replica set `rs0`, disk-backed) + full automated suites.
**No real production deployment was performed** — this document is the
release gate, not a deployment.

## 1. Executive summary

UnQU meets the release gate for a **controlled single-instance
production deployment** behind a TLS reverse proxy, subject to the
explicitly accepted risks in §18. Core invariants (tenant isolation,
queue correctness, authn/z, realtime authz) are test-verified;
recoverability was proven by an actual restore test; graceful shutdown
was implemented and code-verified (live POSIX signal delivery pending
first deploy). Remaining items are owner decisions (dependency majors,
retention policy, pen test), not hidden defects.

**Recommendation: READY WITH EXPLICITLY ACCEPTED RISKS** (§20).

## 2. Deployment architecture (proposed)

```
Internet → TLS reverse proxy (nginx/Caddy/ALB)
             ├─ /            → static SPA (client/dist, SPA fallback)
             ├─ /api/*       → Node server :4000
             └─ /socket.io/* → Node server :4000 (WebSocket upgrade)
Node server (single instance) → MongoDB replica set (rs0, auth, TLS)
```

Assumptions: single app instance (required until shared Socket.IO
adapter + distributed rate limiting exist — SEC-4); same-origin API
keeps `VITE_API_URL` empty and avoids CORS/cookie issues; MongoDB
replica set mandatory (transactions).

Alternative: separate API origin — set `CLIENT_URL` to the SPA origin
and `VITE_API_URL` at build time; CORS is already single-origin locked.

## 3. Runtime requirements

- Node.js ≥20 (developed/tested on v24.19.0); `npm ci` from lockfile.
- Backend: `npm --prefix server run build` → `node dist/index.js`
  (`npm --prefix server start`). Frontend: `npm --prefix client run
  build` → static `client/dist`.
- MongoDB ≥6 replica set with transactions (tested on 9.0.8).
- Reverse proxy MUST pass WebSocket upgrades for `/socket.io` and allow
  long-lived connections (read timeout ≥1h recommended).
- Graceful shutdown implemented: SIGTERM/SIGINT → socket disconnect →
  HTTP drain (10s cap) → mongoose disconnect. In-flight requests drain;
  transactions aborted by Mongo on session end are safe by design
  (atomicity preserved — verified by txn-abort tests).

## 4. Environment-variable reference

See `server/.env.example` (updated) and `client/.env.example`.
Server: `NODE_ENV`, `PORT`, `CLIENT_URL` (single SPA origin — **must be
set explicitly when `NODE_ENV=production`**; the localhost schema
default is rejected in prod, UNQU-1001), `MONGODB_URI` (replicaSet +
auth + TLS), `JWT_SECRET` (≥32 chars, per-env unique, placeholder values
rejected in prod), `JWT_EXPIRES_IN/ISSUER/AUDIENCE`, `RATE_LIMIT_*`,
`LOG_LEVEL`, `RATE_LIMIT_PUBLIC_MAX`. Config is zod-validated at boot —
missing/invalid values fail fast with sanitized messages.

## 5. Dependency audit status (re-run 2026-12-10)

| Package | Installed | Advisory | Exposure | Decision |
|---|---|---|---|---|
| mongoose→mongodb | 8.24.12 | GHSA-qmhq-mh7j-xr7c, GHSA-77w5-j825-v4qm (critical) | LOW — URI is operator-controlled; SRV redirect needs hostile URI; timeout reply needs specific server conditions | **ACCEPTED** — fix requires mongoose 9 (breaking); scheduled review |
| zod | 3.25.76 | GHSA-mrhx-c7xc-m3w5 (high) | LOW — 1mb body cap + no huge constrained collections | **ACCEPTED** — fix requires zod 4 (breaking); scheduled review |
| react-router-dom | **7.18.7** | was 4×high on v6 | — | **FIXED this task** — upgraded; typecheck+38/38 tests+build PASS |
| ws (via engine.io-client) | 8.21.3 | GHSA-37g9-w4hg-h9qr (high) | DEV-ONLY effectively — browsers use native WebSocket; ws pkg only in Node/jsdom test path; engine.io-client pins ~8.21 | **ACCEPTED** — no client-side fix available without upstream |
| vitest/tinypool/esbuild etc. | devDeps | various | DEV-ONLY — not shipped | **ACCEPTED** — upgrade with toolchain |

## 6. Security readiness

`docs/SECURITY_AUDIT.md` remains current: **0 CRITICAL / 0 HIGH**
confirmed. SEC-NEW-1 socket suspension fix verified. Open accepted
risks carried into §18. External penetration test still recommended
(SEC-8) — automated tests cannot prove a negative.

## 7. Database topology

- Replica set REQUIRED (transactions for issuance/transitions).
- Auth: dedicated DB user, least privilege; TLS in transit.
- Mongoose default pool (5) adequate at measured load; tune only with
  evidence.
- Indexes: explicit deployment via UNQU-911 — `--check` then serialized
  `--apply`; never rely on `autoIndex` in production.

## 8. Index deployment procedure

```bash
cd server
npm run db:indexes -- --check   # read-only; exit 1 if missing/conflict
# resolve conflicts/duplicates manually (docs/DATABASE_OPERATIONS.md)
npm run db:indexes -- --apply   # serialized; creates safe missing only
npm run db:indexes -- --check   # expect exit 0 — all EQUIVALENT
```

Verified: unit/integration tests + CLI end-to-end on isolated DB +
dev `unqu` DB 24/24 equivalent.

## 9. Backup and restore

- **Production procedure (documented, tools not installed locally):**
  `mongodump --uri=<prod-uri> --out=/backups/unqu-$(date +%F)` daily +
  point-in-time oplog archiving if replica-set oplog window allows;
  retain ≥7 daily + 4 weekly; encrypt at rest; test restore monthly.
  Suggested RPO 24h, RTO ≤4h (adjust to owner requirements).
- **Restore verification EXECUTED (2026-12-10):** logical export of a
  seeded DB (organizations/tickets/processlogs incl. unique index) →
  drop → re-import → **counts, index count, and ObjectId types
  verified identical** (176ms for fixture; scales linearly). Databases
  dropped afterwards. `mongodump` binary path itself untested locally —
  first production backup must validate the actual tool.

## 10. Migration procedure

No migration framework exists or is needed today (additive-only
changes so far). Procedure for future schema changes: backup → deploy
code that tolerates old+new shapes → migrate → verify → (optional)
cleanup. Rollback: app rollback only; **DB changes are not rolled back
automatically** — index rollback = never drop on app rollback.

## 11. ProcessLog retention

Append-only, unbounded growth. Feeds: ticket history (UNQU-413),
analytics (802–804), audit. Deletion would corrupt analytics/audit —
**no TTL**. Options documented for owner: archival to cold storage by
event age (requires new job — not implemented), or accept growth
(indexed queries stay fast; storage grows linearly ~2 docs/ticket-op).
**Owner decision required** before any retention implementation.

## 12. Performance and capacity

Production-equivalent re-bench EXECUTED against real MongoDB 9.0.8
rs0 (`unqu_perf`, disk-backed, same host):

| Workload | Real-Mongo result | vs in-memory |
|---|---|---|
| Issuance sequential | p50 19ms, ~43 rps | ≈ same |
| Issuance @25 conc | p50 750ms, p99 4.2s | ≈ same → bottleneck is Sequence-doc txn serialization, NOT storage |
| Snapshot @400 | ~15–24ms | ≈ same |
| call-next storm | p50 ~89ms, 0 dupes | ≈ same |
| serve | p50 ~35ms | faster |
| report | p50 25.6ms, 139 rps | improved path holds |
| lookup | p50 ~9ms, limiter 429 verified | same |
| socket | 50 conns, 50/50 fan-out | same |

Capacity guidance: comfortable to thousands of concurrent customers
per event; issuance ceiling ~20-40/s per event (Sequence doc) — reopen
B1 (range allocation ADR) only if a real event approaches it. Snapshot
degrades beyond ~5k simultaneous WAITING — design review trigger.
Socket.IO verified to 50 conns; single instance + in-memory adapter is
the supported topology.

## 13. Logging and monitoring

- Structured JSON logs (method/path/status/durationMs); errors log
  message only — no secrets, tokens, or customer data (verified).
- Health: `GET /api/v1/health` → liveness `{status, uptime, db}`;
  `GET /api/v1/health/ready` → **503 `SERVICE_UNAVAILABLE` while MongoDB
  is unreachable** (UNQU-1001) — point orchestrator readiness checks at
  `/ready`, alert on `db!==connected`.
- Minimum recommended alerting: process down, /health db≠connected,
  5xx rate >1%, p95 latency >2s, Mongo unreachable, disk >80%.
  No monitoring stack added (owner selects provider — e.g. any
  Prometheus/Grafana or hosted APM; pino→exporter is a future task).

## 14. Deployment procedure (repeatable)

```bash
# 1. validate revision + lockfile install
git rev-parse HEAD && npm ci
# 2. checks
npm run typecheck && npm test && npm run build
# 3. production env (server/.env.production — never commit)
# 4. DB: verify reachable, backup fresh, then:
cd server && npm run db:indexes -- --check   # must exit 0 (or apply first)
# 5. deploy artifacts: server/dist + client/dist + .env.production
# 6. start: NODE_ENV=production node dist/index.js (or pm2/systemd)
# 7. verify: /api/v1/health → 200; /api/v1/health/ready → 200 (503 until DB up)
# 8. run smoke suite (§17); verify SIGTERM drain on first deploy (§15)
```

## 15. Graceful shutdown

Implemented in `server/src/index.ts` (UNQU-910): SIGTERM/SIGINT →
`io.close()` (drops sockets) → `httpServer.close()` (drains in-flight,
Node≥19 closes idle keep-alive) → `mongoose.disconnect()`; 10s force
cap; idempotent. **Live-signal verification pending** — Windows dev
environment cannot deliver POSIX signals to a detached process;
verify on first Linux deploy (`kill -TERM <pid>` → expect
"shutdown complete" log + exit 0). Code path reviewed; no queue-state
corruption path (txns are atomic; aborted txns roll back cleanly —
proven by existing abort tests).

## 16. Rollback procedure

- App: redeploy previous `dist` + previous env; restart. Socket clients
  reconnect automatically (reconnection + ticket:sync resync verified).
- DB: app rollback does NOT reverse data/index changes — never drop
  indexes on rollback; old code tolerates extra indexes.
- Catastrophic: restore latest verified backup (§9) into a fresh DB,
  repoint `MONGODB_URI`, restart.

## 17. Smoke tests

Executed evidence (isolated stack): Playwright E2E **14/14** —
customer journey (issue→track→live updates→DONE), operator journey
(login→assigned counters→call/serve/complete via real UI), admin
journey (events/workflows/counters/members/analytics + role denial).
Security regression: tenantIsolation 8, securityAudit 11, realtime 11,
publicTickets 8, counterAuthz — all green in the 460-test suite.
Pre-deploy smoke = rerun `npm run test:e2e` against staging.

## 18. Risk register

| # | Risk | Class | Blocks launch? |
|---|---|---|---|
| R1 | SEC-1 lookupToken plaintext at rest | ACCEPTED RISK — 256-bit tokens, single-ticket scope; hash-at-rest needs migration+client re-issue decision | No — owner may schedule hardening |
| R2 | SEC-2 multi-IP issuance abuse | ACCEPTED RISK — per-IP limit only; needs product policy | No — monitor issuance rate |
| R3 | SEC-3 legacy `auth.ticketId` socket credential | ACCEPTED RISK — deprecation path documented | No |
| R4 | SEC-4/5 single-instance + no refresh tokens | ACCEPTED — documented decisions (ADR-009) | No — constrains topology |
| R5 | mongoose 8 / mongodb driver advisories | ACCEPTED — low exploitability; mongoose 9 upgrade is breaking | No — schedule review |
| R6 | zod 3 advisory | ACCEPTED — 1mb cap mitigates | No |
| R7 | ws dev-only advisory | ACCEPTED — not shipped to browsers | No |
| R8 | Sequence-doc issuance ceiling ~20-40/s/event | ACCEPTED — realistic events far below; ADR required to change | No — monitor |
| R9 | Snapshot cost >~5k waiting | ACCEPTED — design-review trigger documented | No |
| R10 | ProcessLog unbounded growth | PENDING OWNER — retention/archival decision required | No — grows linearly, indexed |
| R11 | Single instance only | ACCEPTED — horizontal scaling needs adapter+store | No — documented topology |
| R12 | External pen test not done | PENDING — recommended before public launch | Owner decision |
| R13 | mongodump path untested locally | PENDING — validate on first real backup | No — procedure documented |
| R14 | Graceful-shutdown live signal | PENDING — POSIX verification at first deploy | No — code reviewed |

## 19. Outstanding owner decisions

> **2026-12-13 update (UNQU-1002):** infra providers SELECTED — Atlas
> Free (MongoDB 8.0), Render Free backend, Cloudflare Pages frontend,
> Render env-var secrets, ₹0 budget. Provisioning runbook:
> `docs/ATLAS_M0_DEPLOYMENT.md`. Still open below: backup policy details,
> monitoring provider, and the non-infra items.

1. ProcessLog retention/archival policy (R10).
2. Whether to schedule mongoose 9 / zod 4 major upgrades (R5/R6).
3. Public-launch timing vs external penetration test (R12/SEC-8).
4. SEC-1 hash-at-rest migration appetite (R1).
5. Per-event public issuance policy beyond per-IP limit (R2).
6. Backup frequency/RPO-RTO targets and storage (R13 inputs).
7. Monitoring provider selection (§13).

## 20. Final release recommendation

**READY WITH EXPLICITLY ACCEPTED RISKS** — for a controlled
single-instance deployment behind TLS with the §14 procedure, §9
backup verification repeated on the production tool, and §17 smoke
suite green on staging. Not ready for: multi-instance deployment,
unreviewed public launch without pen test, or any topology change
without re-running this gate.
