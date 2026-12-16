# VERIFICATION_BASELINE.md — UnQU Phase 1 Baseline Evidence

**Captured:** 2026-12-14 (before any code modifications)  
**Environment:** Windows, PowerShell 5.1, Node.js `v24.19.0`, npm `11.17.0`, MongoDB 9.0 installed (`rs0` on `127.0.0.1:27017`), offline sandbox (`BypassSandbox: false`) except where explicitly noted for local port/DB probes.

---

## Baseline Summary Table

| Check | Command | Result | Evidence | Notes |
|---|---|---|---|---|
| Root typecheck | `npm run typecheck` | **PASS** | `tsc -p tsconfig.json --noEmit` (server) + `tsc -b --noEmit` (client), exit `0` | Clean before changes |
| Root build | `npm run build` | **PASS** | Server `tsc` + Client `tsc -b && vite build` (97 modules, `dist/` emitted), exit `0` | Clean before changes |
| Client unit/component tests | `npm --prefix client test` | **PASS** | `vitest run`: **8 passed (8)** files, **38 passed (38)** tests (23.72s) | Uses mocked `fetch` / hooks in jsdom |
| Server tests (default env) | `npm --prefix server test` | **FAIL** | `vitest run`: **44 failed \| 8 passed (52)** files, **51 passed \| 421 skipped (472)** tests, exit `1` | Pre-existing defect: `mongodb-memory-server` defaults to `7.0.24` (absent from cache) and fails `ENOTFOUND fastdl.mongodb.org` offline; `realtime.test.ts` `afterAll` also threw `TypeError` on `sio.close` |
| Server tests (`MONGOMS_VERSION=8.0.0`) | `$env:MONGOMS_VERSION='8.0.0'; npm --prefix server test` | **PASS** | `vitest run`: **52 passed (52)** files, **472 passed (472)** tests (93.23s), exit `0` | Uses cached `mongod-x64-win32-8.0.0.exe` |
| Client E2E (default env) | `npm --prefix client run test:e2e` | **FAIL** | `playwright test`: global setup failed downloading `mongodb-windows-x86_64-7.0.24.zip` (`ENOTFOUND`), exit `1` | Same `MONGOMS_VERSION` cache mismatch |
| Client E2E (`MONGOMS_VERSION=8.0.0`) | `$env:MONGOMS_VERSION='8.0.0'; npm --prefix client run test:e2e` | **PASS** | `playwright test`: **14 passed (14)** (48.6s), exit `0` | Isolated `MongoMemoryReplSet` + backend `:4100` + Vite `:5174` |
| Database replica set (`rs0`) | `node -e` `admin().command({ hello: 1 })` on `127.0.0.1:27017` (`BypassSandbox: true`) | **PASS** | `{"setName":"rs0","isWritablePrimary":true,"me":"127.0.0.1:27017"}` | Local MongoDB 9.0 running as replica set `rs0` |
| Database index preflight | `npm --prefix server run db:indexes -- --check` (`BypassSandbox: true`) | **PASS** | `24 equivalent, 0 missing, 0 conflicting, 0 unexpected`, exit `0` | Connected via pre-existing `server/.env` |
| Server startup (occupied port :4000) | `node dist/index.js` (`BypassSandbox: true`) | **FAIL** | Crashed with unhandled `Error: listen EADDRINUSE :::4000` stack trace | Pre-existing dev server already on `:4000` (`uptime: 22799`, `/health` 200, `/health/ready` 200); uncaught `httpServer` error leaves DB open |
| Client dev startup (occupied port :5173) | `npm --prefix client run dev` (`BypassSandbox: true`) | **PASS** | `Port 5173 is in use, trying another one...` → Vite ready on `:5174`; `/api/v1/health/ready` proxy returned `200` | Pre-existing Vite dev server already serving `:5173` |

---

## Pre-Existing Failure Classification

1. **Test runner failure without `MONGOMS_VERSION=8.0.0` (Server + E2E):** Pre-existing environment/configuration gap between `mongodb-memory-server` default (`7.0.24`) and cached binary (`8.0.0`), plus unguarded teardown in `server/tests/realtime.test.ts` (`sio.close`) when `beforeAll` fails.
2. **Unhandled `EADDRINUSE` crash in `server/src/index.ts`:** Confirmed pre-existing startup diagnostic defect when port `4000` is occupied.
