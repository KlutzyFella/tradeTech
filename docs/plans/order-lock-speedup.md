# Plan: shorten the locked order transaction

## Goal

Cut order latency at 20 and 60 teams by shortening the time each order holds the per-room lock (ADR 0002). Orders stay idempotent, the ledger still balances, and every existing test, E2E included, still passes. Done means before and after numbers from the same load script at 20 and 60 teams (p50/p95/p99, orders/s, lock wait, lock held, round trips per order), plus a short note on what changed and why two simultaneous orders are still correct.

## What the code does today

`placeOrder` (`apps/server/src/trading/order-service.ts`) runs everything inside `withRoomLock` (`apps/server/src/rooms/room-lock.ts`). Read from the code, not yet measured, a filled order makes about 20 round trips while the transaction is open:

| # | Statement | Where | Note |
|---|---|---|---|
| 1 | `BEGIN` | `$transaction` | holds a pool connection from here |
| 2 | `pg_advisory_xact_lock(roomId)` | `withRoomLock` | lock wait happens here |
| 3 | `order.findUnique` (+ stock include) | idempotency check | maybe 2 statements |
| 4 | `room.findUniqueOrThrow` | `evaluate` | |
| 5 | `round.findFirst` running | `evaluate` | |
| 6 | `team.findUniqueOrThrow` | `evaluate` | |
| 7 | `stock.findMany` | `evaluate` | all stocks in the room |
| 8 | `position.findMany` | `evaluate` | all the team's positions |
| 9 | `order.findFirst` last `acceptedAt` | `enforceRateLimit` | |
| 10 | `room.update nextOrderSeq` | `nextAcceptSeq` | |
| 11 | `order.create` (+ stock include) | | maybe 2 statements |
| 12 | `stock.update` pressure, borrow | `applyFillEffects` | |
| 13 | `team.update` cash | `applyFillEffects` | |
| 14 | `stock.findMany` | `recordPrices` | **repeat**: we hold the updated stock from #12 |
| 15 | `pricePoint.createMany` | `recordPrices` | |
| 16 | `position.findUnique` | `applyFillEffects` | **repeat**: #8 already read it |
| 17 | `position.upsert` | `applyFillEffects` | |
| 18 | `room.update nextEventOffset, marketVersion` | `appendRoomEvent` | second update of the same room row as #10 |
| 19 | `roomEvent.create` | `appendRoomEvent` | |
| 20 | `ledgerEntry.create` | `applyFillEffects` | |
| 21 | `COMMIT` | | lock released |

At the runbook's ceiling of about 50 orders/s, each order holds the lock for about 20 ms, which is about 1 ms per round trip on Docker under WSL2. That is consistent with round trips being the cost, but it is a guess until step 1 measures it.

Two other limiters could explain the 60-team number instead, and step 1 must rule them in or out:

- **Pool starvation.** `DATABASE_POOL_MAX` is 10. A queued order holds a pooled connection and an open transaction while it waits on the advisory lock, so 10 queued orders starve the `/market` and `/portfolio` refetches that every `market:changed` signal triggers for every team.
- **Event-loop delay.** Node runs the JS between round trips on one thread that also serves sockets and refetches. Any delay there is spent while holding the lock.

## Constraints that shape the design

- **The lock must be its own statement, before any read that feeds a decision.** Under READ COMMITTED each statement takes its snapshot when it starts. A single statement that both takes the lock and reads would read with a snapshot taken before the lock was granted, so it could miss the previous order's commit. The floor is therefore `BEGIN`, lock, read, write, `COMMIT`: five round trips, while the engine math stays in TypeScript.
- **`acceptedAt` comes from the server clock at insert time.** Prisma fills `@default(now())` on the client and sends it as a parameter (measured in unit 2), so it is taken inside the lock, not at `BEGIN`. The database default `CURRENT_TIMESTAMP` is never used on this path. Moving `BEGIN` (unit 4) does not change it.
- **Liquidation shares the write path.** `recordForcedFill` (`src/risk/liquidation.ts`) calls `applyFillEffects`, so any change to that function's inputs migrates that caller in the same change.
- Server TS stays erasable syntax, ids are decimal strings, money stays `BigInt` paise.

## Steps

Each unit ends in a check and gets its own commit. Do not start a unit until the previous one is green.

### Unit 0: safety net (tests only, green on today's code)

Add to `apps/server/test/trading.test.ts`:

1. **Same requestId, fired 10 times at once.** Exactly one order row, all 10 responses carry the same order, nine report `replayed: true`.
2. **Ledger balances under contention.** 10 teams × 10 orders each, all in flight together in one room. Then for every team: starting cash + sum of ledger entries = `cashPaise`. For every (team, stock): the sum of filled order quantities = position quantity. `acceptSeq` and event offsets run with no gaps and no duplicates. Each filled order has exactly one ledger entry and one price point at its fill.
3. **Liquidation still posts correctly** if no existing test covers `recordForcedFill` end to end (check `src/risk` tests first).

These pass today. They are the gate every later unit must keep green.

### Unit 1: measure before changing anything

Instrument, behind an env flag (`ROOM_LOCK_TRACE=1`), off by default:

- In `withRoomLock`, take timestamps before `$transaction`, at callback start, after the lock returns, after `fn`, and after commit. Record pool wait, lock wait, and lock held (lock granted to commit done), tagged by caller (`order`, `tick`, `news`, and so on).
- Count round trips per transaction by wrapping the `pg.Pool` passed to `PrismaPg` (`src/plugins/db.ts`), with an `AsyncLocalStorage` scope opened by `withRoomLock`. That counts real SQL statements, including `BEGIN` and `COMMIT`, which Prisma-level counters miss.
- Sample event-loop delay with `perf_hooks.monitorEventLoopDelay` during the run.
- Keep stats in memory and print one JSON summary on shutdown, so tracing doesn't add I/O inside the lock. Add a small script that turns it into a table.
- Cross-check the round-trip count independently: `pg_stat_statements` call totals divided by filled orders for one run.

Commit the instrumentation alone. Both sides of the comparison run on code that has it.

Then the baseline. Before running, write down the claim and the noise floor (`benchmark-checklist`). Check `uptime` and `nproc`. Run the production image, as the runbook did, with the unchanged `scripts/loadtest.ts`, at 20 and 60 teams, 60 s, five runs each. Record median and range for: orders/s, order p50/p95/p99, lock wait p95, lock held p50/p95, pool wait p95, round trips per filled and per rejected order, event-loop delay p99, errors and refusals by reason. Run once with tracing off to show tracing does not move p95.

**Decision gate.** If lock held × orders/s is close to 1 (the lock is busy nearly all the time) and round trips × per-trip time explains most of lock held, the premise holds: continue. If pool wait or event-loop delay dominates, the fix is unit 4 or a non-database change, and the plan changes before any code does. Write the result into the plan either way.

**Result (baseline, 2026-12-20): continue with units 2 and 3.** At 60 teams the lock is 94% busy (0.93 to 0.95 over 5 runs). A filled order makes 23 to 24 round trips and holds the lock 21.9 ms at p50, about 1 ms per statement after the lock. Only about 0.3 ms of that millisecond is network and Postgres. The rest is Node, where Prisma and the pg driver take about half of the main thread's busy time. Removing statements removes that Prisma work too. Pool wait (p95 143 ms) and lock wait (p95 235 ms) are the larger part of 60-team latency, but both come from orders queueing on the saturated lock. Unit 4 stays the next step if refetch latency (p95 525 ms at 60 teams) still matters after units 2 and 3. The numbers and evidence are in [docs/perf/order-lock.md](../perf/order-lock.md).

### Unit 2: don't do it again (small, no new SQL)

- Pass the team's position, already read in `evaluate`, into `applyFillEffects` and drop `position.findUnique` (#16). Liquidation passes its own.
- Write the price point from the updated stock row #12 returns and drop the `stock.findMany` in `recordPrices` (#14). The ticker keeps the existing `recordPrices`.
- Take the order sequence and the event offset in one `room.update` (#10 and #18 merged) on the fill path.
- Drop the `include` on `order.create` and the idempotency `findUnique`. The ticker is already in the `stock` row from `evaluate`.

Expected: about 20 → 15 round trips. Re-run unit 0, the full server suite, and one 60-team load run.

**Result: done in `30d4da4`.** A traced local run counted 18 statements inside the lock for a filled order instead of 23, and 12 instead of 14 for a rule rejection. Unit 2 was not measured on its own in the A/B. The A/B measured units 2 and 3 together (see unit 3).

### Unit 3: do it less (merge reads)

Fold #3 to #9 (prior order, room, running round, team, stocks, positions, last `acceptedAt`) into one statement issued after the lock: one `$queryRaw` with `json_agg` subqueries, parsed at the boundary into the same `Room`, `Team`, `Stock`, `Position` shapes `evaluate` uses today, so the engine call does not change. Run `pstack:architect` on the query's shape before writing it.

Expected: about 15 → 9 round trips. Re-run unit 0, the suite, and a load run.

**Result: done in `fe3d647`.** Measured in the interleaved A/B of 21 Dec (quiet host state, 4 to 5 runs per side), units 2 and 3 together give these results:

- A filled order sends 12 statements inside the lock instead of 23, and a rule rejection sends 6 instead of 14.
- At 60 teams, order p95 fell from 349 ms to 213 ms and p50 from 197 ms to 63 ms. Lock held p50 for a filled order fell from 16.7 ms to 10.8 ms, and lock utilisation from 0.94 to 0.66.
- At 20 teams, order p95 fell from 98 ms to 71 ms and lock held p50 from 18.8 ms to 13.5 ms.
- Errors stayed at 0 and the outcome mix is unchanged. Every one of these moved by more than its run-to-run range.
- At 60 teams the limiter moved from the room lock to the Node process. The app container uses 92% of one core, and a profiled run showed the main thread 85% busy. At 150 teams the lock is again 95% busy, at 51 to 61 orders/s.

The tables and evidence are in [docs/perf/order-lock.md](../perf/order-lock.md).

### Unit 4: do it when they're not looking (only if unit 1 shows pool or lock wait matters)

- **Replay fast path.** Before taking the lock, look up `(teamId, requestId)`. If a committed order exists, return it without the lock. Orders are never updated after insert, so the stored row is final. A miss falls through to the locked check, and the `(teamId, requestId)` unique index stays the backstop.
- **In-process per-room queue** in front of `withRoomLock`, so queued orders on one instance wait without holding a pool connection or an open transaction. The advisory lock stays the correctness guarantee across instances.

### Unit 5: do it cheaper (only if units 2 to 4 miss the target)

Merge the write phase (order insert, stock, team, position upsert, price point, room counters, room event, ledger) into one statement with data-modifying CTEs. That gets close to the five-round-trip floor, but it is raw SQL replacing typed Prisma writes. Run `pstack:interrogate` on it first, and stop at unit 4 if the target is already met.

### Decision on units 4 and 5 after the A/B: not warranted now

At 20 teams order p95 is 71 ms and nothing saturates. At 60 teams p95 is 213 ms with no errors, and the order rate is the load test's pacing limit. The limiter at 60 teams is the Node process, not the lock, which is 66% busy.

- Unit 4 reduces neither Node CPU nor lock held time. It would take pool wait out of order and refetch latency (pool wait p95 66 ms at 60 teams, about 0.9 s at 150). Do it only if refetch latency at 60 or more teams becomes a problem, or before running rooms above 60 teams.
- Unit 5 would cut the 12 statements to about 5. The A/B shows that when units 2 and 3 halved the statements, the Node part of the hold fell only 15 to 30%. Unit 5 would therefore shorten the hold by less than its statement count suggests, and it replaces typed Prisma writes with raw SQL.
- If rooms above 60 teams become a goal, measure where the Node process spends its time first. About 82% of the statements an order causes, 57 per order, run outside the lock as refetch reads and session lookups. The refetch path is likely the larger lever on Node CPU. That is inferred from statement counts, not profiled.

### Unit 6: after numbers, note, PR

- Rerun the exact baseline protocol, alternating old and new builds (A, B, A, B) so drift hits both sides. Five runs per side per team count.
- Write `docs/perf/order-lock.md`: before and after table, run count, range, the limiter on each side, round trips per order from both counters, and the concurrency note (below). Update the capacity table in `docs/runbook.md`, including 150 teams once.
- `pnpm test`, `pnpm typecheck`, and Playwright at both sizes, `e2e/a11y.spec.ts` included.
- `/deslop`, then `pstack:no-comments`, then `pstack:thermos` on the branch, then open the PR with the primary number in the body.

**Status (21 Dec).** The interleaved A/B, the perf page and the runbook update are done. Two before runs were lost to host suspends, so the quiet set has 4 runs per side at 20 teams, and 4 before and 5 after at 60 teams. `pnpm test`, `pnpm typecheck` and Playwright at both sizes, `e2e/a11y.spec.ts` included, pass at `fe3d647`. The review passes and the PR remain.

## The concurrency note (draft, to confirm against the final code)

Two orders for one room that arrive together each open a transaction and call `pg_advisory_xact_lock(roomId)`. Postgres grants it to one. The other blocks until the first commits or rolls back, because a transaction-scoped advisory lock is released only then. Every read that feeds a decision is a statement issued after the lock returns, so under READ COMMITTED the second order sees the first's committed cash, positions, pressure, sequence and offsets. Merging statements changes how many round trips the critical section takes, not what it reads or when, so the serial order is the same as before. The only read moved outside the lock (unit 4) returns an order row that is already committed and never changes. A request that misses it takes the locked path and checks again, and the unique `(teamId, requestId)` index rejects a second insert even if code is wrong.

## Target, written before measuring

Lock held per filled order at least halved, round trips per filled order at or under 9, and 60-team p95 at or under half of today's, with zero errors and the same refusal mix. If the run-to-run range is wider than the change, the verdict is inconclusive, not a win.

**Against the target (A/B, 21 Dec).** The change is a clear improvement, but it misses the target as written. Lock held p50 for a filled order fell 35% at 60 teams and 28% at 20 teams, short of halved. A filled order makes 12.2 round trips, above the target of 9. The 60-team order p95 fell 39%, short of half. Errors stayed at 0 and the refusal mix is unchanged. The target assumed the whole hold cost scaled with the statement count. The Node part of the hold did not shrink in proportion.

## Perf issue playbook (verbatim checklist)

- [ ] 1. Capture a baseline trace via the matching driver skill. Vet the baseline, and each later number, with the **benchmark-checklist** skill. (Units 0–1; driver is `scripts/loadtest.ts` against the production image.)
- [ ] 2. Trace the code to ground hypotheses. Don't claim a perf ceiling without running it first. Try the performance mantras in order, cheapest first. When an earlier mantra meets the target, stop. (Units 2–5 follow mantras 2, 3, 5 and 7.)
- [ ] 3. Plan the fix from the trace. If it crosses a function boundary, `architect` first. Delegate implementation to a subagent using your configured perf-issue model. Review the diff. Capture a post-fix trace. Apply **sequence-verifiable-units**.
- [ ] 4. Parse and compare the artifacts. "Inconclusive" or wrong-surface is not a pass. Flag it.
- [ ] 5. Cite the measurement in the PR.
- [ ] 6. Run **Opening a PR**.
