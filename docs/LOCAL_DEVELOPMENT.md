# LOCAL_DEVELOPMENT.md — UnQU Local Development Guide

Quickstart + troubleshooting for running UnQU on a local machine.
The exhaustive Windows PowerShell walkthrough (MongoDB replica-set setup,
full env reference, index management) lives in
[`LOCAL_SETUP.md`](../LOCAL_SETUP.md) — read it if anything below is unclear.

---

## 1. Prerequisites

| Tool | Verified version | Notes |
|---|---|---|
| Node.js | 20+ (developed on v24.19.0) | `node -v` |
| npm | 11+ | `npm -v` |
| MongoDB | 6.0+ (developed on 9.0.x; Atlas target is 8.0) | **Must be a replica set (`rs0`)** — transactions are mandatory |

MongoDB replica-set requirement: queue issuance, workflow publish, membership
changes, and ticket transitions all run inside `withTransaction`. A standalone
`mongod` will boot the app but every transactional endpoint will fail.

## 2. MongoDB setup (Windows)

Full detail: `LOCAL_SETUP.md` §2. Short version:

```powershell
# mongod.cfg must contain:
#   replication:
#     replSetName: "rs0"
# then restart the MongoDB service and initialize once:
mongosh --eval "rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: '127.0.0.1:27017' }] })"
mongosh --eval "db.hello()"   # expect setName=rs0, isWritablePrimary=true
```

Do **not** re-run `rs.initiate()` on an already-initialized set.

## 3. Install

```powershell
cd C:\Users\sachi\Desktop\UnQU   # repository root
npm ci
```

`npm ci` installs root tooling, then `postinstall` → `npm run setup` runs
`npm ci` inside `server/` and `client/` from their committed lockfiles —
fully reproducible. (`npm install` also works; it runs the same setup.)

> First install is slow on this project (~15–20 min observed) because the
> registry is remote; subsequent runs hit the npm cache.

## 4. Environment

```powershell
Copy-Item server\.env.example server\.env
# edit server/.env: set JWT_SECRET (>=32 chars) — see LOCAL_SETUP.md §4.2
# client/.env is OPTIONAL — Vite proxy defaults work out of the box.
```

Dev defaults that must be true:

- `MONGODB_URI=mongodb://127.0.0.1:27017/unqu?replicaSet=rs0`
- `PORT=4000`, `CLIENT_URL=http://localhost:5173`, `NODE_ENV=development`

## 5. Database indexes (one-time / after schema changes)

```powershell
npm run db:indexes:check   # read-only; exit 1 if anything is missing
npm run db:indexes:apply   # creates only missing indexes; safe to re-run
```

## 6. Run

```powershell
npm run dev
```

Starts backend (`tsx watch`, :4000) and frontend (Vite, :5173) together.

- Frontend: http://localhost:5173
- Backend: http://localhost:4000 — API base `/api/v1`
- Liveness: `GET /api/v1/health` · Readiness: `GET /api/v1/health/ready`
  (503 while MongoDB is unreachable)

Useful routes: `/login` (staff), `/operator` (operator console),
`/admin` (org admin), `/issue?event=<id>` (customer issuance),
`/track?token=<lookupToken>` (customer tracking).

## 7. Test

```powershell
npm run typecheck     # both apps
npm test              # server vitest + client vitest
npm run test:e2e      # Playwright — isolated replSet + backend :4100 + Vite :5174
npm run build         # production build of both apps
```

Tests never touch the dev database: they spin up an isolated
`mongodb-memory-server` replica set. On a machine with no cached mongod
binary, the first run downloads one into `%USERPROFILE%\.cache\mongodb-binaries`;
if `7.0.24` is absent but another version is cached, the test helpers
auto-select the cached version (set `MONGOMS_VERSION` to override).

## 8. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Invalid environment configuration` at boot | `server/.env` missing/incomplete | `Copy-Item server\.env.example server\.env`; ensure `JWT_SECRET` ≥32 chars |
| `port 4000 is already in use` | stale dev server / E2E leftover | `Get-Process node` → stop it, or change `PORT` (+ `VITE_API_TARGET` if non-default) |
| `/health/ready` → 503 | MongoDB down or wrong `MONGODB_URI` | `Start-Service MongoDB`; check URI |
| Transactions fail / `500` on register or issue | mongod not a replica set | finish §2 (`replSetName` + `rs.initiate`) |
| `Could NOT download mongod` during tests | offline + empty binary cache | pre-seed `%USERPROFILE%\.cache\mongodb-binaries` or set `MONGOMS_VERSION`/`MONGOMS_SYSTEM_BINARY` |
| esbuild/mongodb-memory-server postinstall warnings | npm allow-scripts policy | harmless — platform binaries resolve anyway; approve via `npm approve-scripts` only if issues appear |
| Vite picks :5174 instead of :5173 | :5173 already in use | stop the other process or use the printed port |

## 9. Clean restart

```powershell
# stop: Ctrl+C in the npm run dev terminal (graceful: sockets → http → mongo)
# wipe local dev data (DESTRUCTIVE — dev DB only):
mongosh "mongodb://127.0.0.1:27017/unqu?replicaSet=rs0" --eval "db.dropDatabase()"
npm run db:indexes:apply
npm run dev
```

Never point `MONGODB_URI` at a shared/production database for local dev.
