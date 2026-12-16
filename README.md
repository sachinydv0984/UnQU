# UnQU

Configurable, event-based queue management platform. Organizations define queue
workflows through configuration (no code changes); customers take tokens and track
their position; operators call tokens at counters.

> **Status:** Feature-complete; production release gate passed
> (READY WITH EXPLICITLY ACCEPTED RISKS — see `docs/PRODUCTION_READINESS.md`).
> See `CURRENT_STATE.md` for verified implementation truth and `MASTER_TASKS.md`
> for the task backlog.

## Repository layout

```text
UnQU/
├── client/    # React + TypeScript + Vite frontend
├── server/    # Node.js + Express + TypeScript backend (MongoDB, Socket.IO)
├── docs/      # architecture, requirements, API, schema, decisions
├── AGENTS.md  # AI agent development rules
├── CURRENT_STATE.md
├── MASTER_TASKS.md
└── README.md
```

## Getting started

Full guide: [`docs/LOCAL_DEVELOPMENT.md`](./docs/LOCAL_DEVELOPMENT.md) (quickstart +
troubleshooting) and [`LOCAL_SETUP.md`](./LOCAL_SETUP.md) (exhaustive Windows
PowerShell walkthrough incl. MongoDB replica-set setup).

### Prerequisites

- Node.js 20+ and npm
- MongoDB 6.0+ running as a **replica set (`rs0`)** — transactions are mandatory for queue/auth operations

### Install & run (Windows PowerShell)

```powershell
# 1. Install root, server, and client dependencies (reproducible, lockfile-exact)
npm ci

# 2. Configure environment (copy templates)
Copy-Item server\.env.example server\.env   # set MONGODB_URI and JWT_SECRET (>=32 chars)
Copy-Item client\.env.example client\.env   # optional; Vite proxy handles /api and /socket.io

# 3. Verify/apply MongoDB indexes (with MongoDB rs0 running)
npm run db:indexes:check
npm run db:indexes:apply

# 4. Run both apps (from repo root)
npm run dev
```

- Frontend: http://localhost:5173
- Backend API: http://localhost:4000/api/v1 (liveness: `/api/v1/health`, readiness: `/api/v1/health/ready`)

> **Slow/blocked network?** `mongodb-memory-server`'s install-time postinstall can
> stall `npm ci` downloading a mongod binary the tests don't even use. Set
> `$env:MONGOMS_DISABLE_POSTINSTALL='true'` (or `MONGOMS_VERSION=<cached version>`)
> before installing — see `docs/LOCAL_DEVELOPMENT.md` §8.

## Scripts

| Command | Description |
|---|---|
| `npm ci` / `npm install` | Install root, `server/`, and `client/` dependencies (`ci` = lockfile-exact) |
| `npm run dev` | Start client + server in watch mode |
| `npm run build` | Production build of both apps |
| `npm test` | Run server + client unit/integration test suites |
| `npm run test:e2e` | Run Playwright end-to-end suite (isolated stack) |
| `npm run typecheck` | TypeScript check of both apps |
| `npm run db:indexes:check` | Read-only check of MongoDB index catalog |
| `npm run db:indexes:apply` | Safely create missing MongoDB indexes |

Per-package scripts live in `client/package.json` and `server/package.json`.

## Production deployment

Full release gate, risk register, and owner decisions:
`docs/PRODUCTION_READINESS.md`. Selected deployment stack + provisioning
runbook: `docs/ATLAS_M0_DEPLOYMENT.md` (Atlas Free + Render Free +
Cloudflare Pages). Operator procedures: `docs/DATABASE_OPERATIONS.md`.

**Prerequisites**

- Node.js 20+ (developed on v24), MongoDB **replica set** (transactions are
  mandatory — standalone mongod will not work).
- A TLS reverse proxy terminating HTTPS and forwarding `/api/*` and
  `/socket.io/*` (with WebSocket upgrade) to the Node process; static
  `client/dist` served for everything else (SPA fallback).
- **Single application instance only** — in-memory rate limits and the
  Socket.IO adapter do not coordinate across instances.

**Environment** (`server/.env`, never committed — see `server/.env.example`)

- `NODE_ENV=production`, `PORT`, `MONGODB_URI` (replica set + auth + TLS),
  `JWT_SECRET` (≥32 chars, unique per environment, not a placeholder),
  `CLIENT_URL` (**must be set explicitly** in production — the localhost
  default is rejected), `JWT_*`, `RATE_LIMIT_*`, `LOG_LEVEL`.
- Config is Zod-validated at boot; invalid/missing values exit(1) with a
  sanitized issue list before the server starts.

**Build & start**

```bash
npm ci
npm run typecheck && npm test && npm run build   # server tsc + client vite build
cd server && npm run db:indexes -- --check       # must exit 0 (apply per docs/DATABASE_OPERATIONS.md if needed)
NODE_ENV=production node server/dist/index.js    # or pm2/systemd
```

**Health probes**

- `GET /api/v1/health` — liveness (200 while the process runs; `data.db`
  reports Mongo state).
- `GET /api/v1/health/ready` — readiness; **503 `SERVICE_UNAVAILABLE`**
  while MongoDB is unreachable. Point orchestrator readiness checks here.

**Deployment limitations**

- No CI/CD, container images, or hosting-specific config is included —
  provisioning targets are owner decisions (PRODUCTION_READINESS §19).
- Graceful shutdown (SIGTERM/SIGINT) is implemented; verify `kill -TERM`
  on the first Linux deploy (risk R14).
- Backups require `mongodump`/`mongorestore` on the DB host — procedure in
  PRODUCTION_READINESS §9; validate the actual binaries on first backup.

## Documentation

Start with `docs/PROJECT_OVERVIEW.md`, then `docs/SYSTEM_ARCHITECTURE.md`.
Key references: `docs/QUEUE_ENGINE.md`, `docs/API_DOCUMENTATION.md`,
`docs/DATABASE_SCHEMA.md`, `docs/DECISIONS.md`.
