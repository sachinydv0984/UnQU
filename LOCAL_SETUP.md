# LOCAL_SETUP.md — UnQU Windows Local Development Guide

This guide provides step-by-step **Windows PowerShell** instructions to set up, verify, and run UnQU on a clean local Windows machine.

---

## 1. Prerequisites

1. **Node.js 20+** (verified on `v24.19.0`) and **npm** (verified on `11.17.0`).
   ```powershell
   node -v
   npm -v
   ```
2. **MongoDB Community Server** (6.0+, verified on `9.0.x`) and **MongoDB Shell (`mongosh`)**.
   - MongoDB **must run as a replica set (`rs0`)** because UnQU uses multi-document MongoDB transactions for registration, workflow publishing, ticket issuance, and queue transitions.
   - Docker is **not required** (native Windows MongoDB is the verified local topology).

---

## 2. MongoDB Installation & Replica Set (`rs0`) Setup

### 2.1 Verify or Start the MongoDB Windows Service
```powershell
Get-Service MongoDB
# If Stopped:
Start-Service MongoDB
```

### 2.2 Configure `mongod.cfg` for Replica Set `rs0`
Open `C:\Program Files\MongoDB\Server\<version>\bin\mongod.cfg` (Administrator editor) and ensure the `replication` section is enabled:
```yaml
net:
  port: 27017
  bindIp: 127.0.0.1

replication:
  replSetName: "rs0"
```
Restart the MongoDB service after editing `mongod.cfg`:
```powershell
Restart-Service MongoDB
```

### 2.3 Initialize and Verify Replica Set `rs0`
Run `mongosh` once to initialize `rs0` (only needed on first setup):
```powershell
mongosh --eval "rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: '127.0.0.1:27017' }] })"
```
Verify `rs0` is writable primary:
```powershell
mongosh --eval "db.hello()"
```
Expected output includes `"setName": "rs0"` and `"isWritablePrimary": true`.

---

## 3. Repository Installation

From the repository root (`UnQU\`):
```powershell
npm install
```
`npm install` installs root tooling and automatically runs `postinstall` (`npm run setup`) to install dependencies for both `server\` and `client\`.

---

## 4. Environment Configuration

UnQU uses per-package environment files (`.env` files are gitignored and never committed).

### 4.1 Create `server/.env` (Required)
```powershell
Copy-Item server\.env.example server\.env
```
For local development with the local `rs0` MongoDB instance, verify `server/.env` contains:
```dotenv
PORT=4000
NODE_ENV=development
CLIENT_URL=http://localhost:5173
MONGODB_URI=mongodb://127.0.0.1:27017/unqu?replicaSet=rs0
JWT_SECRET=change-me-to-a-long-random-string
JWT_EXPIRES_IN=15m
JWT_ISSUER=unqu
JWT_AUDIENCE=unqu-api
RATE_LIMIT_WINDOW_MS=900000
RATE_LIMIT_LOGIN_MAX=10
RATE_LIMIT_REGISTER_MAX=30
RATE_LIMIT_PUBLIC_MAX=60
LOG_LEVEL=info
```
Generate a stronger secret at any time (required in `production`):
```powershell
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

### 4.2 Environment Variable Reference (`server/.env`)

| Variable | Required | Default / Dev Value | Purpose |
|---|---|---|---|
| `PORT` | No | `4000` | Backend HTTP + Socket.IO port |
| `NODE_ENV` | No | `development` | `development` \| `test` \| `production` |
| `CLIENT_URL` | Yes in prod | `http://localhost:5173` | Allowed CORS origin & `trackingUrl` base (prod rejects localhost default) |
| `MONGODB_URI` | **Yes** | `mongodb://127.0.0.1:27017/unqu?replicaSet=rs0` | MongoDB replica-set connection string |
| `JWT_SECRET` | **Yes** | min 32 chars | HS256 signing secret (placeholders rejected when `NODE_ENV=production`) |
| `JWT_EXPIRES_IN` | No | `15m` | JWT access-token TTL |
| `JWT_ISSUER` | No | `unqu` | JWT `iss` claim |
| `JWT_AUDIENCE` | No | `unqu-api` | JWT `aud` claim |
| `RATE_LIMIT_WINDOW_MS` | No | `900000` | Rate-limit window in ms (15 min) |
| `RATE_LIMIT_LOGIN_MAX` | No | `10` | Max `/auth/login` requests per IP per window |
| `RATE_LIMIT_REGISTER_MAX` | No | `30` | Max `/auth/register` requests per IP per window |
| `RATE_LIMIT_PUBLIC_MAX` | No | `60` | Max `/public/*` requests per IP per window |
| `LOG_LEVEL` | No | `info` | `fatal` \| `error` \| `warn` \| `info` \| `debug` \| `trace` |

### 4.3 `client/.env` (Optional)
No `client/.env` is needed for local development because Vite proxies `/api` and `/socket.io` to `http://localhost:4000`. If overriding defaults:
```powershell
Copy-Item client\.env.example client\.env
```
| Variable | Required | Default | Purpose |
|---|---|---|---|
| `VITE_API_URL` | No | `""` (empty) | Explicit API base URL if not using Vite proxy |
| `VITE_SOCKET_URL` | No | `""` (empty) | Explicit Socket.IO URL if not using Vite proxy |
| `VITE_API_TARGET` | No | `http://localhost:4000` | Vite dev proxy target |

---

## 5. Initialize Database Indexes

Check and apply the 24 Mongoose model indexes to your local `unqu` database:
```powershell
npm run db:indexes:check
# If missing indexes are reported:
npm run db:indexes:apply
```

---

## 6. Run & Verify Locally

### 6.1 Start Backend & Frontend
```powershell
npm run dev
```
- Frontend: `http://localhost:5173`
- Backend API: `http://localhost:4000/api/v1`

### 6.2 Verify Health & Readiness
In another PowerShell window:
```powershell
Invoke-RestMethod http://localhost:4000/api/v1/health
Invoke-RestMethod http://localhost:4000/api/v1/health/ready
```
Expected readiness response:
`success: True`, `data: @{status=ready; db=connected}`.

### 6.3 Application Routes
- Home: `http://localhost:5173/`
- Staff Login: `http://localhost:5173/login`
- Operator Console: `http://localhost:5173/operator`
- Admin Console: `http://localhost:5173/admin`
- Customer Ticket Issuance: `http://localhost:5173/issue?event=<eventId>`
- Customer Live Tracking: `http://localhost:5173/track?token=<lookupToken>`

### 6.4 Run Verification Suites
```powershell
npm run typecheck
npm test
npm run build
npm run test:e2e
```
> **Note on test databases:** Server tests (`vitest`) and E2E tests (`playwright`) run against an isolated `mongodb-memory-server` replica set, never against your dev database. On first run on a machine with no cached binary in `%USERPROFILE%\.cache\mongodb-binaries`, `mongodb-memory-server` downloads the `mongod` binary once.

---

## 7. Shutdown

Press `Ctrl+C` in the terminal running `npm run dev` to gracefully shut down Socket.IO, HTTP server, and Mongoose connections.

---

## 8. Troubleshooting

| Symptom | Cause | Resolution |
|---|---|---|
| `Invalid environment configuration: MONGODB_URI ...` | `server/.env` missing or incomplete | Run `Copy-Item server\.env.example server\.env` and verify `MONGODB_URI` & `JWT_SECRET` (≥32 chars) |
| `port 4000 is already in use` | Another backend process holds `:4000` | Stop the existing Node process or change `PORT` in `server/.env` (and `VITE_API_TARGET` in `client/.env`) |
| `503 SERVICE_UNAVAILABLE` on `/health/ready` | MongoDB is stopped or `MONGODB_URI` is wrong | `Start-Service MongoDB` and verify `MONGODB_URI` |
| `mongodb is not running as a replica set` warning / `500` on register/issue | `mongod` started without `replSetName: "rs0"` or `rs.initiate()` | Complete §2.2 and §2.3 above |
| `EADDRINUSE` or leftover E2E processes | Interrupted Playwright run | Check `Get-Process node` if needed and retry `npm run test:e2e` |
