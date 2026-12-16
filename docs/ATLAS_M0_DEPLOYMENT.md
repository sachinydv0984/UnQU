# Atlas M0 + Render Free + Cloudflare Pages — Deployment Runbook (UNQU-1002)

Status: **owner-executable provisioning guide**. No Atlas/Render/Cloudflare
resources have been created by the engineering agent — account creation and
secret entry are owner actions. Nothing here contains real credentials.

Selected stack (owner decision, ₹0/month):

| Component | Provider / plan |
|---|---|
| Database | MongoDB Atlas **Free cluster** (formerly M0) |
| Backend | Render **Free** web service (Node.js) |
| Frontend | Cloudflare **Pages** (static SPA) |
| Secrets | Render environment variables |
| Source | GitHub |

---

## 1. Compatibility audit result (executed)

| Item | Result |
|---|---|
| Atlas Free MongoDB version | **8.0** (Atlas-managed patch upgrades) |
| App driver | `mongodb` 6.20.0 — officially supports **all MongoDB 8.0 server features** (driver ≥6.10) |
| App ODM | `mongoose` 8.24.12 on driver 6.20 — no upgrade needed |
| Transactions | Atlas Free = 3-node replica set → `withTransaction`/sessions fully supported. All UnQU queue ops (issuance, sequence, call-next, transitions, ProcessLog, idempotency) run inside transactions — **unchanged** |
| Indexes | 24 declared indexes incl. unique/partial/sparse — all standard `createIndex` semantics, supported on 8.0 |
| Aggregation/change streams/collation | Aggregation pipelines used (analytics, queue ops) — stable on 8.0. **No change streams, no `$where`, no mapReduce.** `collation` appears only as index-metadata comparison in the index-deploy tool — not a server feature dependency |
| Server-version-specific commands | None found — standard CRUD + `listIndexes` + `createIndex` + transactions |
| Local test evidence | Full server suite **472/472** on MongoDB 9.0.8 rs0 AND **472/472 on MongoDB 8.0.0** (2026-12-13, `MONGOMS_VERSION=8.0.0`) |

**Conclusion:** no code changes required for MongoDB 8.0. Do NOT upgrade
mongoose/driver — current versions are compatible.

## 2. Atlas provisioning (owner steps)

1. Create Atlas account at cloud.mongodb.com (free).
2. **Create Cluster → Free (M0)**:
   - Cloud provider: **AWS**
   - Region: **Asia Pacific (Mumbai) `ap-south-1`** if offered for Free
     tier; otherwise the nearest supported Free region
     (e.g. Singapore `ap-southeast-1`).
   - Cluster name e.g. `unqu-prod`.
3. **Database Access → Add DB User**:
   - Username e.g. `unqu-app` (not `admin`).
   - Authentication: password — generate a long random password
     (`openssl rand -base64 32`); store in a password manager.
     **Never paste the password or connection string into chat/tickets.**
   - Privileges: **readWrite on database `unqu` only** (specific-db
     privilege, not `atlasAdmin`/`readWriteAnyDatabase`).
4. **Network Access → IP Access List**: see §3 — do this AFTER the Render
   service exists (you need its outbound ranges).
5. **Connect → Drivers → Node.js**: copy the `mongodb+srv://` connection
   string, insert the password where `<password>` appears. The URI already
   contains `tls` via SRV — do not add credentials anywhere else.

## 3. Network access — Render egress IPs (important)

Render services send outbound traffic from **shared regional CIDR ranges**
(published per workspace/service; dedicated IPs cost $100/mo — excluded by
the ₹0 budget).

**Recommended (bounded) approach:**

1. Deploy/create the Render web service first (any starter app is fine —
   you only need its egress ranges).
2. Render Dashboard → service → **Connect → Outbound** tab → copy the IP
   ranges for the service's region.
3. Atlas → Network Access → add **each CIDR** to the IP Access List.
4. Optionally restrict further by also requiring Atlas's TLS + SCRAM auth
   (always on for `mongodb+srv`).

**Exposure note:** Render's ranges are shared with other Render customers —
this is meaningfully better than `0.0.0.0/0` but not a private network.
Atlas still enforces authentication + TLS; the DB user is least-privilege.

**Fallback (requires explicit owner approval):** `0.0.0.0/0` allowlist —
acceptable ONLY because Atlas enforces authn/z + TLS and the credential is
high-entropy; document it as an accepted risk if Render ranges prove
impractical (e.g. ranges change). Do **not** enable Atlas "temporary
access" for production — it expires.

## 4. Render backend environment variables

Render Dashboard → service → **Environment**. Set (never commit; Render
injects `PORT` automatically — leave it):

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `MONGODB_URI` | the Atlas `mongodb+srv://unqu-app:<pwd>@<host>/unqu?retryWrites=true&w=majority` string |
| `CLIENT_URL` | `https://<your-pages-domain>.pages.dev` (exact Pages origin — **must be explicit in prod**, localhost default is rejected) |
| `JWT_SECRET` | freshly generated ≥32-char secret (`openssl rand -base64 48`) — placeholder values are rejected in prod |
| `JWT_EXPIRES_IN` / `JWT_ISSUER` / `JWT_AUDIENCE` | defaults `15m` / `unqu` / `unqu-api` (optional) |
| `RATE_LIMIT_*`, `LOG_LEVEL` | defaults fine; set `LOG_LEVEL=info` |

Build/start settings for the Render **Web Service** (Node):

- Root directory: repository root
- Build command: `npm --prefix server install && npm --prefix server run build`
- Start command: `node server/dist/index.js`
- Health check path: `/api/v1/health/ready` (returns 503 until Mongo connects)

Render free-tier caveats (documented, accepted for portfolio deploy):
web services spin down after inactivity (cold start ~30–60s); Socket.IO
long-lived connections count as activity but idle periods still sleep.
Single instance only — matches architecture.

## 5. Cloudflare Pages frontend

1. Cloudflare Dashboard → **Workers & Pages → Create → Pages → Connect to Git**
   → this repository.
2. Build settings:
   - Framework preset: None (or Vite)
   - Build command: `npm --prefix client install && npm --prefix client run build`
   - Build output directory: `client/dist`
   - Root directory: `/` (repo root)
3. Environment variable (Pages → Settings → Environment variables):
   - `VITE_API_URL` = `https://<your-render-service>.onrender.com`
     (API origin only — client appends `/api/v1/...`; **never** put secrets
     in `VITE_*` vars — they ship to the browser).
4. SPA fallback: Cloudflare Pages serves `index.html` for unknown paths by
   default for SPA projects — verify client-side routes (`/track`, `/login`,
   `/operator`, `/admin`) load after deploy; if 404s appear, add a
   `_redirects` file `/* /index.html 200` in `client/public/`.
5. Set `CLIENT_URL` on Render to the final `*.pages.dev` origin.

## 6. Post-deploy verification (owner-executable)

Run after first deploy — evidence required for UNQU-1002 closure:

```bash
# 1. Liveness + readiness
curl https://<render>.onrender.com/api/v1/health        # 200, db:connected
curl https://<render>.onrender.com/api/v1/health/ready  # 200 ready

# 2. Index gate (from a machine with repo + MONGODB_URI env)
cd server && npm run db:indexes -- --check   # expect exit 0 / 24 equivalent
#    if MISSING → npm run db:indexes -- --apply (serialized, once)

# 3. Smoke (staging-equivalent = the deployed service)
cd client && npx playwright test   # local isolated suite; for deployed-env
                                   # smoke use the manual journey checklist
                                   # in PRODUCTION_READINESS §17
```

Manual smoke on the deployed stack: issue public ticket → track page live
updates → operator login → call/serve/complete → admin analytics load.

## 7. Credential rotation and connection resilience

- **Rotation:** Atlas → Database Access → edit `unqu-app` → new password →
  update `MONGODB_URI` in Render env vars → redeploy/restart. JWT secret
  rotation invalidates all sessions (users re-login) — rotate only if
  compromised. Rotate both on any suspected exposure; never reuse
  dev/staging/prod secrets.
- **Disconnection/reconnection:** Mongoose driver auto-reconnects with
  buffering; `/api/v1/health/ready` returns 503 while `readyState!==1`, so
  the orchestrator stops routing during outages and resumes on reconnect.
  Transactions in-flight during a failover abort cleanly (atomicity
  preserved — verified by txn-abort tests on 9.0.8 and 8.0.0).
- **Atlas failover:** Free clusters do not support test failovers, but
  Atlas still performs managed replica-set elections; expect brief
  write unavailability (~seconds) — readiness probe covers this.

## 8. Backup and recovery (₹0 reality)

**Atlas Free has NO free automated backups** (daily snapshots are a paid
private-preview add-on, $0.10/day — excluded). Practical zero-cost approach:

- **Tool:** `mongodump`/`mongorestore` (MongoDB Database Tools). On M0,
  `--oplog`, `--dumpDbUsersAndRoles`, `--preserveUUID` are unsupported —
  plain logical dumps only.
- **Schedule:** owner-run or GitHub Actions cron (free tier minutes) weekly
  minimum; command:
  `mongodump --uri="$MONGODB_URI" --db=unqu --out=backups/unqu-$(date +%F)`
- **Storage:** encrypted archive outside Atlas (owner machine / private
  object storage). Never commit backups.
- **Verify:** monthly `mongorestore` into a scratch DB and compare counts —
  same procedure verified locally 2026-10/13 (EJSON export→drop→reimport).
- **RPO/RTO:** manual → RPO = time since last dump (target ≤7 days);
  RTO = restore time (small DB → minutes). Acceptable for portfolio;
  revisit if real customer data lands.

## 9. Verification status

| Check | Status |
|---|---|
| MongoDB 8.0 server compat | **PASS** — driver 6.20 officially supports all 8.0 features; **full server suite 472/472 (52 files) executed against a real MongoDB 8.0.0 replica-set binary** (`MONGOMS_VERSION=8.0.0 npx vitest run`, 2026-12-13) — transactions, unique/partial indexes, concurrent issuance, call-next, idempotency, tenant isolation all green |
| Atlas cluster provisioned | PENDING — owner action |
| Network access list configured | PENDING — owner action (needs Render ranges) |
| MONGODB_URI in Render env | PENDING — owner action |
| Index `--check`/`--apply` on Atlas | PENDING — after provisioning |
| Post-deploy smoke | PENDING — after UNQU-1003/1004 |
