# Performance Audit — UNQU-909

Date: 2026-12-10 · Method: source audit + reproducible load benchmark on an
**isolated** mongodb-memory-server replica set (NOT production hardware or
the dev database). All numbers are local relative measurements — see §14.

## 1. Executive summary

The queue engine is correct under concurrency (zero duplicate claims,
unique sequences across bursts) and comfortably fast at realistic event
scale. One confirmed inefficiency was found and fixed: the event report
endpoint scanned the full ProcessLog history **three times in parallel**;
it now performs **one** scan shared by all log-derived sections
(~38% report throughput gain at benchmark scale, growing with log volume).

The dominant structural bottleneck is **per-event issuance serialization**
on the single `Sequence` document inside the issuance transaction —
correct by design (gapless per-event tokens) but throughput-capped under
high same-event concurrency. Remediation requires a product/architecture
decision (sequence range allocation introduces observable gaps) and is
documented, not implemented.

## 2. Environment

- Node.js v24.19.0, Windows, mongodb-memory-server (WiredTiger, 1-node
  replica set — slower than production disk-backed MongoDB; absolute
  latencies are pessimistic, relative comparisons valid).
- Bench harness: `server/src/scripts/perf-bench.ts`
  (`npx tsx src/scripts/perf-bench.ts`) — real HTTP server + real
  Socket.IO gateway + real Mongoose transactions; seeds via models,
  drives via public API surface.

## 3. Workload model & baseline

Fixture: 1 org / 1 admin / 1 event / 2 counters / 1-step workflow.

| Phase | Workload | Result |
|---|---|---|
| P1 issuance | 100 sequential POST tickets | p50 **17.9ms**, p95 34.7, p99 64.5, ~47 rps, 0 fail |
| P2 issuance | 100 @ concurrency 25 (4 bursts) | p50 **738ms**, p95 ~3.5s, p99 ~4.3s, ~23 rps, 0 fail; **200/200 unique sequences** |
| P3 snapshot | GET queue @200 and @400 waiting | ~13–17ms single-shot |
| P4 call-next | 80 ops across 2 counters @ conc 8 | p50 ~90ms, p99 ~1s, 0 fail; **80 claimed, no dupes** |
| P5 serve | 40 CALLED→SERVING @ conc 8 | p50 ~50ms, p99 ~69ms, 0 fail |
| P6 public lookup | 200 GET lookup | first 60 → 200; rest → **429** (publicLimiter 60/15min working as designed) |
| P7 queue | 20× GET queue @ conc 4 | ~204–217 rps, p50 ~16ms |
| P7 report | 20× GET report @ conc 4 | ~90–95 rps, p50 ~35–43ms, p95 ~64ms (BEFORE) |
| P8 socket | 50 conns + event-room subscribe + fan-out | all connected <1s; **50/50 received queue:updated** |

## 4. Bottleneck analysis

### B1 — Per-event issuance serialization (MEDIUM, structural)

- **Evidence:** sequential p50 18ms vs 25-way concurrent p50 738ms /
  p99 4.3s; throughput drops ~2× (47→23 rps). All issuances for one event
  `$inc` the same `Sequence` doc inside a transaction.
- **Root cause:** single-document write hotspot + transaction commit
  latency; inherent to gapless per-event sequence allocation.
- **Impact:** events with sustained >~20 issuances/sec see multi-second
  tail latency. Realistic event issuance (staff-assisted or modest
  public traffic) is far below this; the public limiter (60/15min/IP)
  further caps anonymous bursts.
- **Options (NOT implemented — needs decision):**
  - Sequence range pre-allocation (e.g. blocks of 100) → gaps on abort;
    changes observable sequence semantics → requires ADR + owner sign-off.
  - Accept: document as known ceiling; revisit if a real event exceeds it.
- **Risk of change:** HIGH (token/sequence invariants) — correctly left
  alone.

### B2 — Event report: triple full-history scan (FIXED)

- **Evidence:** `getEventReport` fanned out to three functions, each
  running its own `ProcessLog.find` over the entire event history
  (documented "shares no intermediate state").
- **Fix:** `loadEventLogs()` — one tenant check + one indexed,
  projection-superset scan; `averageWaitFromLogs`,
  `counterAnalyticsFromLogs`, `stepAnalyticsFromLogs` are pure functions
  over the shared result. Public single-section endpoints unchanged
  (same contracts, same uniform-404).
- **After:** report p50 34.6→**26.1ms**, p95 63.6→**48.7ms**,
  throughput 94.9→**130.7 rps** at ~1.2k logs; the saving grows linearly
  with ProcessLog volume (2 fewer full scans per report) and ~⅓ less
  peak memory.
- **Regression:** `tests/analytics.test.ts` 13/13 — identical metric
  outputs (pure functions, same inputs).

### B3 — Queue snapshot loads all WAITING tickets (LOW, documented)

- `getQueueSnapshot` intentionally loads the full waiting set and ranks
  in memory (`$setWindowFields` can't express compound FIFO — documented
  rejection). 400 waiting → ~13–16ms. At ~10k waiting expect
  several-hundred-ms + memory; acceptable for realistic events; a
  paginated/step-scoped contract would be a product decision.

### B4 — Public lookup rate limiting (VERIFIED control)

- 60 requests then consistent 429 — per-IP limiter works; combined with
  SEC-2's documented multi-IP caveat.

## 5. Concurrency correctness (verified during bench)

- Issuance bursts: 200 tickets → 200 unique sequences, no loss.
- call-next storm (2 counters, 80 ops): exactly 80 claims, state machine
  prevented double-claim (no ticket CALLED twice; losers got
  QUEUE_EMPTY/409 safely).
- Transactions, idempotency, tenant isolation unchanged — full suite green.

## 6. Socket.IO

- 50 concurrent authenticated connections + subscribes <1s; fan-out of
  `queue:updated` to all 50 rooms <2s end-to-end (includes HTTP op +
  post-commit emit). In-memory adapter fine at this scale; Redis adapter
  only needed for multi-instance (documented, UNQU-908/SEC-4).

## 7. Frontend

- Bundle 268 kB JS / 81 kB gzip — reasonable; no measured rendering
  bottleneck identified by inspection (list sizes are event-scale).
  Core Web Vitals not measured (no browser profiling in scope) —
  documented limitation.

## 8. Database observations

- All hot queries ride the UNQU-911 index set (verified equivalent on
  dev DB). `getQueueStatistics` $match on eventId+orgId uses the
  eventId-prefixed indexes; orgId is a residual in-memory filter —
  acceptable (eventId already scopes to one tenant's event).
- Sequence doc is the single write hotspot (B1).

## 9. Remaining risks / recommendations

- Re-benchmark on production-equivalent hardware (disk MongoDB, real
  network) before launch — UNQU-910.
- If same-event issuance demand ever approaches ~20/s sustained, reopen
  B1 with an ADR for range allocation.
- Queue snapshot at >5k simultaneous WAITING tickets warrants a design
  review (pagination or step-scoped fetch).
- ProcessLog growth is unbounded per event — analytics already document
  "windowing is a future concern"; consider TTL/archival strategy in
  UNQU-910.

## 10. Verification

- Bench: `npx tsx src/scripts/perf-bench.ts` (isolated replSet; before &
  after runs recorded above).
- `tests/analytics.test.ts` 13/13; full server suite result in
  CURRENT_STATE.md; typecheck/build clean.
