# Database Operations — Index Deployment (UNQU-911)

UnQU declares all MongoDB indexes in Mongoose model schemas
(`server/src/models/*.ts`) — the single source of truth. Mongoose
`autoIndex` creates them implicitly on first model use in development, but
production deployments should run the explicit, production-safe index
deployment utility instead of relying on implicit startup behavior.

## Commands

Run from `server/` (uses `MONGODB_URI` from `.env` — never commit secrets):

```bash
# Preflight — strictly read-only; reports MISSING / ok / CONFLICT / UNEXPECTED
npm run db:indexes -- --check

# Apply — creates ONLY safely-missing indexes, then verifies the catalog
npm run db:indexes -- --apply
```

Equivalent: `npx tsx src/scripts/deploy-indexes.ts --check|--apply`.
An explicit mode is required — there is no default.

Exit codes:

| Code | Meaning |
|---|---|
| 0 | Success — catalog verified up to date (check) or deployment verified (apply) |
| 1 | Missing indexes, conflicts, duplicate-data blocks, creation failures, or verification failure |
| 2 | Invalid arguments / missing mode |

`--check` exits **1** when required indexes are missing or conflicts
exist — it is safe to use as a deployment gate.

## How indexes are discovered

`server/src/lib/indexDeploy.ts` inventories every index declared on the
registered Mongoose models (`schema.indexes()`): ordered key spec, `unique`,
`sparse`, `partialFilterExpression`, `expireAfterSeconds`, `collation`,
and declared names. The implicit `_id_` index is excluded.

## Classifications

- **MISSING** — no catalog index has the required ordered key spec.
- **ok (EQUIVALENT)** — same ordered key spec AND same semantic options
  (`unique`, `sparse`, `partialFilterExpression`, `expireAfterSeconds`,
  `collation`). Index names and defaults like `sparse:false` are
  normalized — they do not cause false conflicts.
- **CONFLICT** — same key spec but different semantic options. Reported
  with the existing index name/key spec; never auto-resolved.
- **UNEXPECTED** — a catalog index not in the schema inventory. Reported
  only; never modified or dropped.

## Duplicate-data preflight

Before any missing **unique** index is created, the utility counts
duplicate groups under the index's exact semantics (key +
`partialFilterExpression` + sparse field-existence rules). Bounded to 10
groups; document contents are never printed.

- Duplicates found → that index is **refused** (`DUPLICATE` in output);
  other safe indexes still deploy; exit 1.
- If the check cannot faithfully reproduce index semantics → treated as
  unsafe (`unsupported`), the index is refused rather than assumed safe.
- MongoDB remains authoritative at `createIndex` time (code 11000).

## Safety guarantees

The script **never** drops collections, drops/replaces/renames/rebuilds
indexes, deletes or rewrites documents, disables constraints, or modifies
application data. `--check` performs only `listIndexes`.

## Concurrency

Run `--apply` **serialized** — do not run two apply processes against the
same database concurrently. If MongoDB reports an index conflict
(IndexOptionsConflict/IndexKeySpecsConflict), the catalog is re-read: an
index created by a concurrent process counts as verified-equivalent;
anything else is reported as a failure. Reliable multi-process locking is
intentionally out of scope — serialize operationally.

## Failure handling & retry

- Connection/auth failure → exit 1, sanitized error (credentials never
  printed); connection always closed.
- Interrupted/partial deployment → safe to re-run `--apply`; the live
  catalog is re-inspected and already-created indexes are skipped.
- `--check` after `--apply` should report 0 missing / 0 conflicting.

## Manual conflict resolution

1. Inspect the reported existing index (`listIndexes`, Compass, or the
   `CONFLICT` output showing existing name + key spec).
2. Decide: drop the stale index manually
   (`db.<collection>.dropIndex("<name>")`) or correct the schema
   declaration — then re-run `--check` → `--apply`.
3. For `DUPLICATE` blocks: investigate the reported collection/key spec,
   deduplicate data manually, then re-run `--apply`.

Never resolve conflicts by editing data or disabling constraints
automatically.

## Production deployment sequence

1. Deploy code (indexes are NOT required before this step for reads, but
   unique constraints should exist before writes that rely on them).
2. `npm run db:indexes -- --check` — review MISSING/CONFLICT/UNEXPECTED.
3. Resolve conflicts/duplicates manually if reported.
4. `npm run db:indexes -- --apply` — creates missing indexes, verifies.
5. Re-run `--check` — expect exit 0, "catalog is up to date".

## Verification performed (UNQU-911)

- `server/tests/indexDeploy.test.ts` — 7 tests against
  mongodb-memory-server replica set (real MongoDB catalog): inventory
  fidelity, key-order/semantic normalization, preflight missing/equivalent/
  unexpected, apply + idempotency, per-index duplicate refusal with
  untouched records, partial-filter-aware duplicate check.
- CLI verified end-to-end on an isolated real database
  (`unqu_idxcheck` on the local dev MongoDB instance): `--check` → exit 1
  with 24 missing; `--apply` → 22 created + 2 present, catalog verified;
  second `--apply` → 0 created; `--check` → exit 0, 24 equivalent.
  Throwaway DB dropped afterwards. Dev `unqu` DB: 24/24 equivalent.
- Unreachable URI → exit 1 with sanitized error.
