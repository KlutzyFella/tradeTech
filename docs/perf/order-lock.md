# Order lock: time inside the room lock

This page records how long an order holds the per-room lock (ADR 0002), how many SQL round trips it makes there, and what limits order latency. The plan is [docs/plans/order-lock-speedup.md](../plans/order-lock-speedup.md). Both sides of the comparison come from the same harness, and only the image changes. The A/B after units 2 and 3 comes first. The 20 Dec baseline follows it.

## Summary

Same load script, same host, before and after interleaved. Each cell is the median of 4 or 5 runs, in milliseconds unless marked.

| | 20 teams before | 20 teams after | 60 teams before | 60 teams after |
|---|---|---|---|---|
| Order p95 | 98 | 71 | 349 | 213 |
| Round trips, filled order | 23.0 | 12.1 | 23.5 | 12.2 |
| Round trips, rejected order | 14.0 | 6.0 | 14.2 | 6.2 |
| Lock held p50 / p95, filled order | 18.8 / 40.9 | 13.5 / 27.1 | 16.7 / 42.2 | 10.8 / 31.1 |
| Lock utilisation | 0.40 | 0.29 | 0.94 | 0.66 |

- At 60 teams the lock was the limiter before. After the change, Node CPU is the limiter.
- At 150 teams the lock still saturates. Throughput rose from 32–38 to 51–61 orders/s, and p95 fell from 3.2–4.6 s to 1.7–2.2 s.
- The change: every input to an order decision is now read in one statement after the lock. Room counters are reserved in one update. The fill path no longer re-reads rows it already holds. See [What changed](#what-changed) and [Why it is still correct when two orders arrive together](#why-it-is-still-correct-when-two-orders-arrive-together).
- Missed: the plan aimed to halve lock time and reach 9 round trips. Lock time fell 35% and round trips fell to 12.2.
- All numbers come from a WSL2 laptop, not production. Before p95 here is 98 ms and 349 ms, against the runbook's 113 ms and 455 ms. Compare before with after, not with the runbook.

## How to rerun

Build an image from a commit. The label records which commit the server code came from.

```bash
git archive <ref> | docker build -q --label tradetech.commit=$(git rev-parse <ref>) -t tradetech:<tag> -
```

Run one 60-second load test against that image:

```bash
apps/server/scripts/bench-order-lock.sh --image tradetech:<tag> --teams 60 --seconds 60
```

Runs go to `${XDG_CACHE_HOME:-$HOME/.cache}/tradetech-bench/` unless you pass `--out-root`. Each run starts a fresh Postgres 17 with `pg_stat_statements`, applies the image's migrations, creates the host, and starts the app with `ROOM_LOCK_TRACE=true`. Then it runs `apps/server/scripts/loadtest.ts` and snapshots `pg_stat_statements` and `pg_stat_database`. Then it stops the app with SIGTERM, which writes the trace, and removes both containers. Last, it writes `digest.json`, the per-run statistics that the summary's tables use. Pass `--trace 0` to run without tracing. The script's header lists every file a run writes. Images built before tracing switched from `ROOM_LOCK_TRACE=1` to `ROOM_LOCK_TRACE=true`, the 21 Dec `tradetech:baseline` and `tradetech:unit3` among them, refuse `true` at startup. Rerun those with the harness from a commit before that switch, then write the digest with `node apps/server/scripts/bench-order-lock-summary.ts --digest <run dir>`.

Summarise any set of runs:

```bash
node apps/server/scripts/bench-order-lock-summary.ts docs/perf/order-lock/ab-20261221/quiet
```

The summary reads only each run's `digest.json`. To keep a run as evidence in this folder, copy only its small files:

```bash
run=~/.cache/tradetech-bench/<run id>
mkdir -p docs/perf/order-lock/<set>/${run##*/}
cp "$run"/{meta,loadtest,timing,rtt-probe,digest}.json "$run"/{uptime,loadgen-time}.txt docs/perf/order-lock/<set>/${run##*/}/
```

The trace, `docker stats` samples, `pg_stat_statements` snapshot and load-test output stay out of the repo.

The summary groups runs by image, team count and tracing. To compare two images, alternate them (before, after, before, after) so drift on the host hits both sides. Compare only runs made in one host state. A boot/wall clock ratio far below 1 means the host suspended during the run, so discard that run (see "The host slept twice and was slower after the second time").

### Raw artifacts

The repo keeps each run's digest and small files. The raw files of all 39 runs are archived outside the repo as `order-lock-raw-20261221.tar.gz` (5.9 MB, sha256 `3dc9f3fbdf05a0b39b47f69b08df98de1e192f04cf44fd131de0e0b352485e8c`). The raw files are the gzipped traces, `docker-stats.jsonl`, `pg-stats.json`, `loadtest.out` and `loadtest.err`. They were never pushed, so the archive is the only copy. It is kept on the benchmark host in `.bench-scratch/`; ask the author for it.

To regenerate the digests from it, extract the archive and digest every run. The resulting tree matches this folder, digests included:

```bash
mkdir raw && tar -xzf order-lock-raw-20261221.tar.gz -C raw
node apps/server/scripts/bench-order-lock-summary.ts --digest raw/docs/perf/order-lock
```

The per-statement counts quoted in the baseline's round-trip cross-check come from the `pg-stats.json` files in the archive.

## After units 2 and 3: interleaved A/B, 21 Dec

**Verdict.** At 60 teams the after image is faster on every order latency and lock metric. Order p95 fell from 349 ms to 213 ms, p50 from 197 ms to 63 ms, and the lock is 66% busy instead of 94%. At 20 teams order p95 fell from 98 ms to 71 ms. A filled order sends 12 statements inside the lock instead of 23. At 60 teams it holds the lock 35% less at p50. The limiter at 60 teams moved from the room lock to the Node process.

### Setup

- The machine, harness and load are the same as for the baseline: WSL2 with 16 vCPUs, `postgres:17-alpine` with `pg_stat_statements`, `scripts/loadtest.ts` with 10 stocks, 60-second runs, tracing on, and production image defaults (a pool of 10 connections).
- Before is `tradetech:baseline` (`sha256:4218cb222b05`, server code from `f8e98b6`). After is `tradetech:unit3` (`sha256:57aea492231a`, server code from `fe3d647`). `docker inspect` confirmed both commit labels.
- The order was 60 before, 60 after, 20 before, 20 after, five times, then 150 teams once per side. A sixth block and a second 150-team pair replaced two lost runs (see the next section).
- No other project's containers ran. The load average before a run was 0.9 to 3.0. The development Postgres (`tradetech-postgres-1`) was up and idle.
- The host was rebooted after the baseline. The boot/wall clock ratio is now 1.000 in every kept run, against 1.07 to 1.12 on 20 Dec. Latencies from the two days are not comparable, so only the interleaved runs in this section count.

Each run's digest and small files are under [ab-20261221/](order-lock/ab-20261221/), one folder per run. The raw files are in the archive described under "Raw artifacts". App logs are not committed.

### The host slept twice and was slower after the second time

The laptop suspended twice during the series. The boot clock stops during a suspend and the wall clock does not, so each suspend shows as a boot/wall ratio far below 1. Both suspends fell inside the load window of a before run:

- `20261221T080435Z` (before, 60 teams) spanned 2,612 s of wall clock and 24 s of boot clock.
- `20261221T085418Z` (before, 20 teams) spanned 23,765 s of wall clock and 62 s of boot clock.

Those two runs are discarded and not committed.

After the second suspend, which lasted 6.5 hours, both images ran slower. The idle `SELECT 1` probe took 0.21 to 0.26 ms at p50 before the suspend (one run took 0.38 ms) and 0.28 to 0.35 ms after it. A filled order's held p50 at 60 teams rose from about 17 ms to 27 ms on the before image, and from about 11 ms to 20 ms on the after image. The runs after the resume started at 10:30 local time, when the laptop was probably in use. That cause is a guess. The kept runs are split into two folders by host state:

- `quiet/` holds the 17 runs before the second suspend. It has 4 runs per side at 20 teams, and 4 before and 5 after at 60 teams. The verdicts come from this set.
- `after-resume/` holds the 9 runs after it. It has one more interleaved block at 20 and 60 teams, the 20-team after run whose before partner was lost, and both 150-team pairs. Its pairs point the same way as the quiet set, with wider gaps.

### Results at 20 and 60 teams

These numbers come from the quiet set. Each cell is the median across runs with the range in brackets. Latencies are in milliseconds. The verdict rule is strict: if the two ranges overlap, the verdict is "no measurable difference".

| Metric | 20 before (n=4) | 20 after (n=4) | 20 teams | 60 before (n=4) | 60 after (n=5) | 60 teams |
|---|---|---|---|---|---|---|
| Orders per second | 17.1 [17.1, 17.2] | 17.4 [17.3, 17.4] | higher | 45.2 [43.8, 45.6] | 49.3 [48.4, 49.7] | higher |
| Order p50 | 38 [37, 39] | 27 [27, 29] | faster | 197 [184, 227] | 63 [55, 97] | faster |
| Order p95 | 98 [92, 106] | 71 [67, 80] | faster | 349 [320, 437] | 213 [201, 260] | faster |
| Order p99 | 124 [121, 168] | 102 [94, 109] | faster | 655 [606, 847] | 430 [311, 559] | faster |
| Refetch p95 | 103 [94, 107] | 94 [90, 99] | no measurable difference | 310 [283, 365] | 227 [215, 263] | faster |
| Errors | 0 | 0 | same | 0 | 0 | same |
| Round trips, filled order | 23.0 [23.0, 23.1] | 12.1 | fewer | 23.5 [23.4, 23.6] | 12.2 [12.2, 12.3] | fewer |
| Round trips, rejected order | 14.0 [14.0, 14.1] | 6.0 [6.0, 6.1] | fewer | 14.2 [14.2, 14.4] | 6.2 [6.1, 6.2] | fewer |
| Lock held p50, filled | 18.8 [17.7, 19.8] | 13.5 [13.4, 14.6] | faster | 16.7 [16.4, 18.3] | 10.8 [10.5, 11.4] | faster |
| Lock held p95, filled | 40.9 [38.4, 43.8] | 27.1 [25.8, 28.2] | faster | 42.2 [41.1, 42.5] | 31.1 [29.5, 32.9] | faster |
| Lock held p50, rejected | 11.2 [11.2, 12.4] | 7.5 [6.9, 8.0] | faster | 9.7 [9.5, 10.7] | 5.9 [5.7, 6.4] | faster |
| Lock held p95, rejected | 23.0 [22.9, 25.1] | 14.0 [12.5, 16.2] | faster | 28.4 [27.6, 29.7] | 15.0 [14.5, 15.4] | faster |
| Lock wait p95, filled | 45 [38, 60] | 25 [21, 27] | faster | 200 [196, 223] | 101 [94, 130] | faster |
| Pool wait p95, filled | 9.1 [8.0, 10.3] | 8.2 [7.0, 8.6] | no measurable difference | 85.1 [85.1, 109.4] | 66.4 [63.7, 73.1] | faster |
| Lock utilisation | 0.40 [0.39, 0.42] | 0.29 [0.28, 0.30] | lower | 0.94 [0.93, 0.95] | 0.66 [0.65, 0.70] | lower |
| Tick held p50 | 21.4 [21.4, 33.9] | 21.5 [20.6, 25.2] | no measurable difference | 18.5 [17.9, 29.9] | 19.7 [18.8, 20.1] | no measurable difference |
| Tick held p95 | 39.5 [36.5, 59.4] | 45.8 [40.3, 53.6] | no measurable difference | 27.4 [23.6, 52.0] | 36.1 [28.6, 46.2] | no measurable difference |
| Event-loop delay p99 | 3.6 [3.4, 4.0] | 3.6 [3.3, 4.3] | no measurable difference | 4.4 [4.2, 4.9] | 6.0 [5.8, 6.1] | slower |
| App container CPU, median | 50% [48, 51] | 45% [45, 47] | lower | 91% [91, 91] | 92% [89, 92] | no measurable difference |
| Postgres container CPU, median | 32% [32, 34] | 32% [31, 33] | no measurable difference | 69% [69, 69] | 72% [71, 74] | higher |
| Load generator CPU | 0.10 cores | 0.10 cores | same | 0.16 cores | 0.17 cores | same |

Outcomes by reason, as a share of orders, were the same on both images at each team count. Fills were 87 to 89%. `crosses_zero` rejections were 6 to 8%, `wrong_intent` rejections 4%, and `news_pause` refusals 1%. No run had a `rate_limited` refusal.

Orders per second measures a closed loop, not capacity. Each team waits for its response and then sleeps 1.0 to 1.2 s, so 60 teams can place at most about 60 / (1.1 s + latency) orders per second. At the after image's latency that bound is about 51. The after image's 49.3 is at the bound, and it places more orders per second only because each order returns sooner. Refetches rise with orders, by 9% at 60 teams.

### Results at 150 teams

Both 150-team pairs ran in the after-resume host state, so there is no quiet comparison. These are the two runs per side, before then after in each pair.

| Metric | Before, run 1 | Before, run 2 | After, run 1 | After, run 2 |
|---|---|---|---|---|
| Orders per second | 32.4 | 37.9 | 51.0 | 60.8 |
| Order p50 | 3100 | 2459 | 1749 | 1305 |
| Order p95 | 4554 | 3245 | 2192 | 1715 |
| Order p99 | 5038 | 3430 | 3572 | 2521 |
| Refetch p95 | 6778 | 4704 | 3438 | 2866 |
| Errors | 32 | 0 | 0 | 0 |
| Lock utilisation | 0.93 | 0.90 | 0.95 | 0.96 |
| Lock held p50, filled | 27.5 | 22.1 | 17.5 | 14.0 |
| Pool wait p95, filled | 2084 | 1281 | 913 | 859 |
| Ticks in the load window | 28 | 35 | 40 | 51 |
| App container CPU, median | 77% | 79% | 87% | 87% |

The 32 errors in before run `20261221T153149Z` are HTTP 500s. Prisma logged "Transaction API error: Unable to start a transaction in the given time." `withRoomLock` calls `$transaction` with `maxWait: 5_000`, and with pool wait at 2.1 s at p95, some orders waited more than 5 s for a connection. This is how the before image fails when the lock is overloaded, not a harness fault. The second before run, `20261221T154016Z`, had no errors, and neither did the 20 Dec run at 150 teams. That second before run has a boot/wall ratio of 0.994, the only kept run below 1.000, so its wall clock stepped by about 0.4 s.

### The limiter on each side

- **20 teams, both images.** Nothing saturates. The lock is 40% busy before and 29% after. The app container uses about half of one core, and Postgres uses a third. Order latency is each order's own service time plus some queueing.
- **60 teams, before.** The room lock is the limiter at 94% busy. Orders that queue on it hold pool connections, so pool wait p95 is 85 ms, and refetches wait for connections too.
- **60 teams, after.** The lock is 66% busy, so it is no longer the limiter. The Node process is. The app container uses 92% of one core at the median and 103% at p90. A CPU profile of one after run at 60 teams shows the main thread 85% busy during the load. That run had tracing off and the profiler on, ran in the after-resume host state, and is not in the tables. Prisma client takes 36% of the main thread's busy time and the pg driver 13%, about the same share as in the baseline profile. Event-loop delay p99 rose from 4.4 to 6.0 ms, the one metric that got worse. This confirms that Node CPU becomes the limiter at 60 teams, with one qualification. The app container was already at 91% on the before image. What changed is that the lock stopped being the tighter bound. Orders per second at 60 teams still sits at the load generator's pacing bound, so neither limiter caps throughput yet.
- **150 teams, before.** The room lock caps throughput at 32 to 38 orders per second, 90 to 93% busy. Pool wait p95 reaches 1.3 to 2.1 s, and one run hit the 5-second transaction `maxWait`.
- **150 teams, after.** The room lock is the limiter again, 95 to 96% busy, at 51 to 61 orders per second. Each hold is now mostly Node time: Node's share of the filled order's held p50 is 0.67 to 0.72, and the app container uses 87% of one core. The ceiling is still the lock, and the cost inside the lock is Node work.

### Where a filled order's lock-held time goes

The split uses the method described under the baseline (network is statements after the lock multiplied by the idle round-trip p50, Postgres execution comes from `pg_stat_statements`, and the rest is the Node process). These ranges cover the quiet set's runs, at p50, in milliseconds.

| Side and team count | Held p50 | Statements after the lock | Network | Postgres execution | Node process | Node share |
|---|---|---|---|---|---|---|
| Before, 20 teams (n=4) | 17.7 to 19.8 | 21 | 4.4 to 4.7 | 1.1 to 1.2 | 11.8 to 14.0 | 0.67 to 0.71 |
| After, 20 teams (n=4) | 13.4 to 14.6 | 10 | 2.1 to 2.2 | 1.2 | 10.0 to 11.3 | 0.75 to 0.77 |
| Before, 60 teams (n=4) | 16.4 to 18.3 | 21 | 4.3 to 8.0 | 1.0 to 1.1 | 9.3 to 11.3 | 0.51 to 0.68 |
| After, 60 teams (n=5) | 10.5 to 11.4 | 10 | 2.1 to 2.9 | 0.9 to 1.0 | 7.3 to 8.1 | 0.66 to 0.72 |

Halving the statements halved the network part. Postgres execution stayed about the same, because the one SELECT does the work of the seven reads it replaced. The Node part fell by only 15 to 30%. Node time inside the lock is therefore not proportional to the statement count. The likely reason is that the event loop runs other requests' callbacks, such as refetches and socket writes, between one order's statements. That is inferred from these numbers, not profiled per order. It means that removing more statements (unit 5) would shorten the hold by less than the count suggests.

On both images, held time is longer at 20 teams than at 60. This is not explained. CPU power states at the lower load are a guess.

### Round-trip cross-check

In all 26 kept runs, the `pg_advisory_xact_lock` calls in `pg_stat_statements` equal the traced lock spans. In the quiet set, the traced round trips inside lock spans, ticks included, are 22.7 to 23.4 per order before and 11.9 to 12.8 after. Postgres saw 78.5 to 81.1 statements per order in all before, and 68.8 to 70.2 after. The statements outside the lock, which are mostly refetch reads and session lookups, stayed at 55.5 to 57.7 per order on both images. They are now about 82% of all the statements an order causes.

### What changed

Unit 2 (`30d4da4`) dropped repeated statements from the locked order path:

- `applyFillEffects` takes the position row that the order already read under the lock, instead of reading it again with `position.findUnique`. Liquidation passes the row it closes.
- The fill's price point takes its mid from the row that `stock.update` returns, so the fill path no longer runs the `stock.findMany` in `recordPrices`.
- A fill reserves its order sequence number, event offset and market version in one `room.update` (`reserveFillCounters`). Before, it updated the room row once for the sequence and again in `appendRoomEvent`.
- `order.create` has no `include`, which cost a SELECT of the order and of the stock after the INSERT.

Unit 3 (`fe3d647`) made the seven decision reads one statement:

- The team's prior order with this request id, the room, whether a round is running, the team, the room's stocks, the team's positions, and the team's last `acceptedAt` are read by one `$queryRaw` SELECT in `loadOrderInputs` (`apps/server/src/trading/order-inputs.ts`). The order sends it after the lock. `judge` then applies the gates and calls the engine as a pure function of that result.
- `previewOrder` makes the same single read without a transaction. It never writes.

Measured here, a filled order sends 12 statements inside the lock instead of 23, and a rule rejection sends 6 instead of 14. Both counts include `BEGIN` and `COMMIT`.

### Why it is still correct when two orders arrive together

Each point was checked against the code at `fe3d647`.

1. `withRoomLock` (`apps/server/src/rooms/room-lock.ts`) is unchanged since `f8e98b6`. After `BEGIN`, its first statement is `SELECT pg_advisory_xact_lock(roomId)`, on its own. Postgres grants the lock to one transaction. The other transaction waits until the holder commits or rolls back.
2. Every read that feeds a decision is a separate statement, sent after the lock statement returns. `loadOrderInputs` is the first call inside the callback. `withRoomLock` sets no isolation level, so the transaction runs at the Postgres default, READ COMMITTED. Each statement takes its snapshot when it starts, so the read sees everything the previous holder committed.
3. The merged writes run inside the same transaction and under the same lock. `recordFill` (`apps/server/src/trading/fills.ts`) reserves the counters, inserts the order and applies the fill, all with the callback's `tx`.
4. Idempotency still has two layers. The lookup of a prior order by `(teamId, requestId)` is part of the locked read. The unique index `@@unique([teamId, requestId])` on `orders` rejects a second insert even if the code were wrong.
5. The room-row UPDATE now runs earlier, never later. Before, a fill updated the `rooms` row before the order insert, for the sequence, and again after the position upsert, for the event offset and market version. Now one update does both at the first of those points. The row lock it takes is held from that point to commit, as before.
6. The contention tests in `apps/server/test/trading.test.ts` pass on this branch. Ten copies of one request id sent together execute once. When ten teams race ten orders each in one room, `expectConsistentBooks` holds: each team's cash equals its ledger sum and its fills, positions equal fills, `acceptSeq` and event offsets have no gaps, and each fill has exactly one ledger posting, one quote event and one price point. The same test checks each stock's pressure against the sum of its fills, so a lost update would fail it.

### Numbers to treat with care

- **Run count.** The quiet set has 4 runs per side at 20 teams, and 4 before and 5 after at 60 teams. That is short of the planned five per side, because two before runs were lost to suspends. Every "faster" verdict above has ranges that do not touch. The 150-team numbers are 2 runs per side in the slower host state.
- **Host state.** Interleaving gives both runs of a pair the same host state. The quiet and after-resume sets ran in different host states, so compare runs only within one set.
- **Clock.** Every kept run has a boot/wall ratio of 1.000, except one 150-team before run at 0.994. The latencies here are therefore close to real time, unlike the 20 Dec numbers, which were about 8% high.
- **Outcome mix.** On 20 Dec, 8 to 10% of orders were refused as `rate_limited` on the same before image. Today no order was. The inferred cause is the 20 Dec wall-clock steps: a 2.4-second step back shortens the gap the server measures between two of a team's orders. The comparisons here are within today's runs, where the mix is the same on both images.
- **CPU.** The container CPU numbers are `docker stats` samples, where 100% is one core.

### Generated tables

These tables are the output of `node apps/server/scripts/bench-order-lock-summary.ts docs/perf/order-lock/ab-20261221/quiet` and of the same command for `ab-20261221/after-resume`.

#### Quiet host state

##### Median [min, max] per configuration

| metric | tradetech:baseline, 60 teams, tracing on (n=4) | tradetech:unit3, 60 teams, tracing on (n=5) | tradetech:baseline, 20 teams, tracing on (n=4) | tradetech:unit3, 20 teams, tracing on (n=4) |
|---|---|---|---|---|
| load avg | 1.23 [0.89, 3.04] | 1.65 [1.36, 2.44] | 1.71 [1.53, 2.38] | 1.22 [1.20, 1.56] |
| sockets | 60 | 60 | 20 | 20 |
| orders/s | 45.2 [43.8, 45.6] | 49.3 [48.4, 49.7] | 17.1 [17.1, 17.2] | 17.4 [17.3, 17.4] |
| order p50 ms | 197 [184, 227] | 63 [55, 97] | 38 [37, 39] | 27 [27, 29] |
| order p95 ms | 349 [320, 437] | 213 [201, 260] | 98 [92, 106] | 71 [67, 80] |
| order p99 ms | 655 [606, 847] | 430 [311, 559] | 124 [121, 168] | 102 [94, 109] |
| refetches | 8826 [8386, 9016] | 9665 [9442, 9754] | 3339 [3337, 3364] | 3379 [3373, 3384] |
| refetch p95 ms | 310 [283, 365] | 227 [215, 263] | 103 [94, 107] | 94 [90, 99] |
| errors | 0 | 0 | 0 | 0 |
| filled share | 0.87 [0.87, 0.87] | 0.87 [0.87, 0.89] | 0.88 [0.87, 0.88] | 0.88 [0.87, 0.89] |
| refused share | 0.01 [0.01, 0.01] | 0.01 [0.01, 0.01] | 0.01 [0.01, 0.01] | 0.01 [0.01, 0.01] |
| clock drift ms | -18 [-19, -16] | -17 [-20, -14] | -16 [-23, -15] | -16 [-17, -14] |
| filled trips | 23.5 [23.4, 23.6] | 12.2 [12.2, 12.3] | 23.0 [23.0, 23.1] | 12.1 [12.1, 12.1] |
| filled held p50 | 16.7 [16.4, 18.3] | 10.8 [10.5, 11.4] | 18.8 [17.7, 19.8] | 13.5 [13.4, 14.6] |
| filled held p95 | 42.2 [41.1, 42.5] | 31.1 [29.5, 32.9] | 40.9 [38.4, 43.8] | 27.1 [25.8, 28.2] |
| filled lock wait p95 | 200 [196, 223] | 101 [94, 130] | 45 [38, 60] | 25 [21, 27] |
| filled pool wait p95 | 85.1 [85.1, 109.4] | 66.4 [63.7, 73.1] | 9.1 [8.0, 10.3] | 8.2 [7.0, 8.6] |
| filled in-tx total p95 | 256 [254, 305] | 139 [130, 182] | 75 [73, 96] | 50 [46, 52] |
| rejected trips | 14.2 [14.2, 14.4] | 6.2 [6.1, 6.2] | 14.0 [14.0, 14.1] | 6.0 [6.0, 6.1] |
| rejected held p50 | 9.7 [9.5, 10.7] | 5.9 [5.7, 6.4] | 11.2 [11.2, 12.4] | 7.5 [6.9, 8.0] |
| rejected held p95 | 28.4 [27.6, 29.7] | 15.0 [14.5, 15.4] | 23.0 [22.9, 25.1] | 14.0 [12.5, 16.2] |
| ticks | 61 [61, 62] | 61 | 61 [61, 62] | 61 |
| tick held p50 | 18.5 [17.9, 29.9] | 19.7 [18.8, 20.1] | 21.4 [21.4, 33.9] | 21.5 [20.6, 25.2] |
| tick held p95 | 27.4 [23.6, 52.0] | 36.1 [28.6, 46.2] | 39.5 [36.5, 59.4] | 45.8 [40.3, 53.6] |
| event-loop delay p99 | 4.4 [4.2, 4.9] | 6.0 [5.8, 6.1] | 3.6 [3.4, 4.0] | 3.6 [3.3, 4.3] |
| lock utilisation | 0.94 [0.93, 0.95] | 0.66 [0.65, 0.70] | 0.40 [0.39, 0.42] | 0.29 [0.28, 0.30] |
| app CPU % median | 91 [91, 91] | 92 [89, 92] | 50 [48, 51] | 45 [45, 47] |
| app CPU % p90 | 99 [98, 102] | 103 [95, 110] | 62 [58, 65] | 55 [54, 55] |
| pg CPU % median | 69 [69, 69] | 72 [71, 74] | 32 [32, 34] | 32 [31, 33] |
| load-gen cores | 0.16 [0.16, 0.16] | 0.17 [0.17, 0.18] | 0.10 [0.09, 0.10] | 0.10 [0.10, 0.11] |
| boot/wall clock ratio | 1.000 [1.000, 1.000] | 1.000 [1.000, 1.000] | 1.000 [1.000, 1.000] | 1.000 [1.000, 1.000] |

##### Runs

| run | load avg | sockets | orders/s | order p50 ms | order p95 ms | order p99 ms | refetches | errors | filled held p50 | filled held p95 | lock utilisation | event-loop delay p99 | app CPU % median | outcomes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 20261221T074956Z-t60-trace1 | 3.04 | 60 | 45.2 | 197 | 356 | 606 | 8826 | 0 | 16.8 | 42.2 | 0.94 | 4.5 | 91 | filled 2406, rejected:crosses_zero 219, rejected:wrong_intent 120, refused:news_pause 25 |
| 20261221T075112Z-t60-trace1 | 2.16 | 60 | 49.7 | 55 | 201 | 430 | 9675 | 0 | 10.5 | 30.4 | 0.65 | 6.1 | 91 | filled 2667, rejected:crosses_zero 213, rejected:wrong_intent 126, refused:news_pause 31 |
| 20261221T075227Z-t20-trace1 | 1.53 | 20 | 17.1 | 39 | 106 | 156 | 3351 | 0 | 17.7 | 42.2 | 0.40 | 3.4 | 48 | filled 920, rejected:crosses_zero 77, rejected:wrong_intent 40, refused:news_pause 10 |
| 20261221T075339Z-t20-trace1 | 1.32 | 20 | 17.3 | 27 | 80 | 102 | 3373 | 0 | 14.2 | 28.2 | 0.29 | 3.6 | 47 | filled 924, rejected:crosses_zero 83, rejected:wrong_intent 41, refused:news_pause 11 |
| 20261221T075449Z-t60-trace1 | 1.23 | 60 | 45.6 | 184 | 349 | 655 | 9016 | 0 | 16.4 | 42.5 | 0.94 | 4.4 | 91 | filled 2438, rejected:crosses_zero 208, rejected:wrong_intent 122, refused:news_pause 29 |
| 20261221T075603Z-t60-trace1 | 2.44 | 60 | 49.4 | 63 | 213 | 311 | 9754 | 0 | 10.8 | 29.5 | 0.65 | 6.1 | 89 | filled 2647, rejected:crosses_zero 225, rejected:wrong_intent 126, refused:news_pause 30 |
| 20261221T075718Z-t20-trace1 | 1.90 | 20 | 17.2 | 38 | 92 | 121 | 3339 | 0 | 18.8 | 38.4 | 0.39 | 3.7 | 50 | filled 914, rejected:crosses_zero 83, rejected:wrong_intent 41, refused:news_pause 11 |
| 20261221T075830Z-t20-trace1 | 1.20 | 20 | 17.4 | 27 | 67 | 102 | 3384 | 0 | 13.5 | 27.1 | 0.29 | 3.7 | 45 | filled 935, rejected:crosses_zero 75, rejected:wrong_intent 42, refused:news_pause 12 |
| 20261221T075941Z-t60-trace1 | 0.89 | 60 | 43.8 | 227 | 437 | 847 | 8386 | 0 | 18.3 | 42.2 | 0.95 | 4.9 | 91 | filled 2338, rejected:crosses_zero 210, rejected:wrong_intent 120, refused:news_pause 25 |
| 20261221T080057Z-t60-trace1 | 1.57 | 60 | 49.3 | 62 | 207 | 424 | 9665 | 0 | 10.7 | 31.1 | 0.66 | 6.0 | 92 | filled 2675, rejected:crosses_zero 194, rejected:wrong_intent 126, refused:news_pause 24 |
| 20261221T080212Z-t20-trace1 | 1.71 | 20 | 17.2 | 37 | 98 | 124 | 3364 | 0 | 19.8 | 40.9 | 0.40 | 3.6 | 50 | filled 928, rejected:crosses_zero 67, rejected:wrong_intent 42, refused:news_pause 12 |
| 20261221T080324Z-t20-trace1 | 1.56 | 20 | 17.4 | 29 | 77 | 94 | 3380 | 0 | 14.6 | 27.7 | 0.30 | 4.3 | 47 | filled 931, rejected:crosses_zero 79, rejected:wrong_intent 40, refused:news_pause 9 |
| 20261221T084816Z-t60-trace1 | 1.36 | 60 | 48.4 | 97 | 260 | 559 | 9442 | 0 | 11.4 | 32.9 | 0.70 | 5.8 | 92 | filled 2570, rejected:crosses_zero 236, rejected:wrong_intent 126, refused:news_pause 29 |
| 20261221T084930Z-t20-trace1 | 2.38 | 20 | 17.1 | 38 | 105 | 168 | 3337 | 0 | 19.3 | 43.8 | 0.42 | 4.0 | 51 | filled 919, rejected:crosses_zero 75, rejected:wrong_intent 42, refused:news_pause 11 |
| 20261221T085041Z-t20-trace1 | 1.22 | 20 | 17.4 | 28 | 71 | 109 | 3379 | 0 | 13.4 | 25.8 | 0.28 | 3.3 | 45 | filled 940, rejected:crosses_zero 68, rejected:wrong_intent 41, refused:news_pause 10 |
| 20261221T085151Z-t60-trace1 | 2.08 | 60 | 45.3 | 197 | 320 | 748 | 8890 | 0 | 16.7 | 41.1 | 0.93 | 4.2 | 91 | filled 2410, rejected:crosses_zero 218, rejected:wrong_intent 121, refused:news_pause 28 |
| 20261221T085305Z-t60-trace1 | 1.65 | 60 | 48.9 | 83 | 238 | 446 | 9482 | 0 | 11.2 | 32.1 | 0.69 | 5.8 | 92 | filled 2609, rejected:crosses_zero 225, rejected:wrong_intent 126, refused:news_pause 30 |

##### Where a filled order's lock-held time goes (per run, p50)

| run | held p50 ms | statements after lock | network (trips x idle RTT p50) ms | Postgres execution ms | Node process (rest) ms | Node share |
|---|---:|---:|---:|---:|---:|---:|
| 20261221T074956Z-t60-trace1 | 16.8 | 21 | 4.5 | 1.1 | 11.3 | 0.67 |
| 20261221T075112Z-t60-trace1 | 10.5 | 10 | 2.1 | 0.9 | 7.5 | 0.71 |
| 20261221T075227Z-t20-trace1 | 17.7 | 21 | 4.7 | 1.1 | 11.8 | 0.67 |
| 20261221T075339Z-t20-trace1 | 14.2 | 10 | 2.1 | 1.2 | 10.8 | 0.76 |
| 20261221T075449Z-t60-trace1 | 16.4 | 21 | 4.4 | 1.0 | 11.0 | 0.67 |
| 20261221T075603Z-t60-trace1 | 10.8 | 10 | 2.6 | 0.9 | 7.3 | 0.67 |
| 20261221T075718Z-t20-trace1 | 18.8 | 21 | 4.6 | 1.2 | 13.1 | 0.70 |
| 20261221T075830Z-t20-trace1 | 13.5 | 10 | 2.1 | 1.2 | 10.3 | 0.76 |
| 20261221T075941Z-t60-trace1 | 18.3 | 21 | 8.0 | 1.1 | 9.3 | 0.51 |
| 20261221T080057Z-t60-trace1 | 10.7 | 10 | 2.1 | 0.9 | 7.6 | 0.72 |
| 20261221T080212Z-t20-trace1 | 19.8 | 21 | 4.6 | 1.2 | 14.0 | 0.71 |
| 20261221T080324Z-t20-trace1 | 14.6 | 10 | 2.1 | 1.2 | 11.3 | 0.77 |
| 20261221T084816Z-t60-trace1 | 11.4 | 10 | 2.9 | 1.0 | 7.6 | 0.66 |
| 20261221T084930Z-t20-trace1 | 19.3 | 21 | 4.4 | 1.2 | 13.7 | 0.71 |
| 20261221T085041Z-t20-trace1 | 13.4 | 10 | 2.2 | 1.2 | 10.0 | 0.75 |
| 20261221T085151Z-t60-trace1 | 16.7 | 21 | 4.3 | 1.1 | 11.3 | 0.68 |
| 20261221T085305Z-t60-trace1 | 11.2 | 10 | 2.2 | 0.9 | 8.1 | 0.72 |

##### Round-trip cross-check against pg_stat_statements (stats window: reset before load-test setup, read after the load)

| run | pg advisory-lock calls | traced lock spans | pg calls, all statements | traced round trips in lock spans | pg calls / order | traced in-lock trips / order | outside lock / order | xact_commit |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 20261221T074956Z-t60-trace1 | 2851 | 2851 | 220662 | 63109 | 79.7 | 22.8 | 56.9 | 99370 |
| 20261221T075112Z-t60-trace1 | 3118 | 3118 | 209774 | 36220 | 69.1 | 11.9 | 57.1 | 108839 |
| 20261221T075227Z-t20-trace1 | 1126 | 1126 | 84745 | 24448 | 80.9 | 23.4 | 57.6 | 37906 |
| 20261221T075339Z-t20-trace1 | 1138 | 1138 | 74154 | 13438 | 70.0 | 12.7 | 57.3 | 38025 |
| 20261221T075449Z-t60-trace1 | 2879 | 2879 | 224631 | 63574 | 80.3 | 22.7 | 57.6 | 100859 |
| 20261221T075603Z-t60-trace1 | 3109 | 3109 | 210919 | 36116 | 69.7 | 11.9 | 57.7 | 109895 |
| 20261221T075718Z-t20-trace1 | 1128 | 1128 | 84516 | 24393 | 80.6 | 23.3 | 57.3 | 37725 |
| 20261221T075830Z-t20-trace1 | 1143 | 1143 | 74450 | 13522 | 70.0 | 12.7 | 57.3 | 38250 |
| 20261221T075941Z-t60-trace1 | 2775 | 2775 | 211285 | 61743 | 78.5 | 22.9 | 55.5 | 94439 |
| 20261221T080057Z-t60-trace1 | 3101 | 3101 | 209526 | 36224 | 69.4 | 12.0 | 57.4 | 108423 |
| 20261221T080212Z-t20-trace1 | 1128 | 1128 | 85061 | 24512 | 81.1 | 23.4 | 57.7 | 37952 |
| 20261221T080324Z-t20-trace1 | 1138 | 1138 | 74317 | 13490 | 70.2 | 12.7 | 57.4 | 38155 |
| 20261221T084816Z-t60-trace1 | 3042 | 3042 | 204552 | 35462 | 69.1 | 12.0 | 57.1 | 105624 |
| 20261221T084930Z-t20-trace1 | 1127 | 1127 | 84505 | 24446 | 80.7 | 23.3 | 57.4 | 37510 |
| 20261221T085041Z-t20-trace1 | 1138 | 1138 | 74354 | 13532 | 70.2 | 12.8 | 57.4 | 38116 |
| 20261221T085151Z-t60-trace1 | 2859 | 2859 | 221904 | 63205 | 79.9 | 22.8 | 57.1 | 99981 |
| 20261221T085305Z-t60-trace1 | 3071 | 3071 | 205723 | 35713 | 68.8 | 11.9 | 56.9 | 106519 |

#### After the resume

##### Median [min, max] per configuration

| metric | tradetech:unit3, 20 teams, tracing on (n=2) | tradetech:baseline, 150 teams, tracing on (n=2) | tradetech:unit3, 150 teams, tracing on (n=2) | tradetech:baseline, 60 teams, tracing on (n=1) | tradetech:unit3, 60 teams, tracing on (n=1) | tradetech:baseline, 20 teams, tracing on (n=1) |
|---|---|---|---|---|---|---|
| load avg | 1.75 [1.75, 1.89] | 1.08 [1.08, 2.16] | 1.32 [1.32, 1.64] | 1.52 | 2.22 | 2.17 |
| sockets | 20 | 150 | 150 | 60 | 60 | 20 |
| orders/s | 17.1 [17.1, 17.2] | 32.4 [32.4, 37.9] | 51.0 [51.0, 60.8] | 33.5 | 41.9 | 16.9 |
| order p50 ms | 31 [31, 35] | 2459 [2459, 3100] | 1305 [1305, 1749] | 626 | 283 | 47 |
| order p95 ms | 113 [113, 138] | 3245 [3245, 4554] | 1715 [1715, 2192] | 1038 | 520 | 145 |
| order p99 ms | 181 [181, 183] | 3430 [3430, 5038] | 2521 [2521, 3572] | 1500 | 916 | 249 |
| refetches | 3300 [3300, 3339] | 1870 [1870, 2326] | 3283 [3283, 4080] | 4061 | 7433 | 3345 |
| refetch p95 ms | 133 [133, 159] | 4704 [4704, 6778] | 2866 [2866, 3438] | 1083 | 523 | 133 |
| errors | 0 | 0 [0, 32] | 0 | 0 | 0 | 0 |
| filled share | 0.88 [0.88, 0.88] | 0.82 [0.82, 0.83] | 0.83 [0.83, 0.83] | 0.87 | 0.87 | 0.89 |
| refused share | 0.01 [0.01, 0.01] | 0.01 [0.01, 0.01] | 0.01 [0.01, 0.01] | 0.01 | 0.01 | 0.01 |
| clock drift ms | -32 [-32, -29] | -28 [-28, -12] | -15 [-15, -7] | -27 | -20 | -17 |
| filled trips | 12.1 [12.1, 12.1] | 23.6 [23.6, 23.6] | 12.6 [12.6, 12.6] | 23.7 | 12.7 | 23.1 |
| filled held p50 | 15.4 [15.4, 19.2] | 22.1 [22.1, 27.5] | 14.0 [14.0, 17.5] | 27.1 | 19.8 | 23.7 |
| filled held p95 | 33.9 [33.9, 43.2] | 38.2 [38.2, 50.2] | 28.6 [28.6, 33.3] | 43.3 | 39.4 | 55.1 |
| filled lock wait p95 | 43 [43, 45] | 286 [286, 359] | 172 [172, 205] | 307 | 204 | 64 |
| filled pool wait p95 | 21.9 [21.9, 23.6] | 1281.1 [1281.1, 2084.4] | 859.2 [859.2, 913.1] | 336.9 | 145.9 | 10.8 |
| filled in-tx total p95 | 77 [77, 86] | 1534 [1534, 2437] | 1019 [1019, 1096] | 612 | 324 | 115 |
| rejected trips | 6.0 [6.0, 6.1] | 14.6 [14.6, 14.6] | 6.6 [6.6, 6.7] | 14.7 | 6.7 | 14.1 |
| rejected held p50 | 9.1 [9.1, 10.7] | 12.3 [12.3, 15.6] | 7.7 [7.7, 9.1] | 15.9 | 10.7 | 15.8 |
| rejected held p95 | 18.0 [18.0, 20.1] | 25.9 [25.9, 29.0] | 15.2 [15.2, 17.7] | 30.2 | 24.1 | 35.6 |
| ticks | 61 | 28 [28, 35] | 40 [40, 51] | 60 | 62 | 61 |
| tick held p50 | 22.8 [22.8, 25.2] | 31.9 [31.9, 35.6] | 33.7 [33.7, 34.1] | 34.2 | 47.4 | 55.0 |
| tick held p95 | 41.7 [41.7, 44.9] | 57.3 [57.3, 67.7] | 61.5 [61.5, 68.2] | 58.3 | 71.6 | 87.7 |
| event-loop delay p99 | 5.0 [5.0, 6.0] | 4.0 [4.0, 4.4] | 5.4 [5.4, 5.4] | 5.0 | 6.2 | 4.5 |
| lock utilisation | 0.33 [0.33, 0.39] | 0.90 [0.90, 0.93] | 0.95 [0.95, 0.96] | 0.97 | 0.92 | 0.52 |
| app CPU % median | 54 [54, 62] | 77 [77, 79] | 87 [87, 87] | 89 | 102 | 58 |
| app CPU % p90 | 67 [67, 79] | 96 [96, 96] | 97 [97, 114] | 107 | 117 | 71 |
| pg CPU % median | 39 [39, 43] | 42 [42, 45] | 62 [62, 62] | 60 | 81 | 38 |
| load-gen cores | 0.12 [0.12, 0.13] | 0.12 [0.12, 0.13] | 0.15 [0.15, 0.16] | 0.15 | 0.19 | 0.11 |
| boot/wall clock ratio | 1.000 [1.000, 1.000] | 0.994 [0.994, 1.000] | 1.000 [1.000, 1.000] | 1.000 | 1.000 | 1.000 |

##### Runs

| run | load avg | sockets | orders/s | order p50 ms | order p95 ms | order p99 ms | refetches | errors | filled held p50 | filled held p95 | lock utilisation | event-loop delay p99 | app CPU % median | outcomes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 20261221T153033Z-t20-trace1 | 1.75 | 20 | 17.1 | 35 | 138 | 183 | 3300 | 0 | 19.2 | 43.2 | 0.39 | 6.0 | 62 | filled 919, rejected:crosses_zero 75, rejected:wrong_intent 41, refused:news_pause 11 |
| 20261221T153149Z-t150-trace1 | 2.16 | 150 | 32.4 | 3100 | 4554 | 5038 | 1870 | 32 | 27.5 | 50.2 | 0.93 | 4.4 | 77 | filled 1825, rejected:wrong_intent 300, rejected:crosses_zero 70, refused:news_pause 15 |
| 20261221T153324Z-t150-trace1 | 1.64 | 150 | 51.0 | 1749 | 2192 | 3572 | 3283 | 0 | 17.5 | 33.3 | 0.95 | 5.4 | 87 | filled 2702, rejected:wrong_intent 288, rejected:crosses_zero 226, refused:news_pause 37 |
| 20261221T153509Z-t60-trace1 | 1.52 | 60 | 33.5 | 626 | 1038 | 1500 | 4061 | 0 | 27.1 | 43.3 | 0.97 | 5.0 | 89 | filled 1804, rejected:crosses_zero 133, rejected:wrong_intent 121, refused:news_pause 20 |
| 20261221T153629Z-t60-trace1 | 2.22 | 60 | 41.9 | 283 | 520 | 916 | 7433 | 0 | 19.8 | 39.4 | 0.92 | 6.2 | 102 | filled 2231, rejected:crosses_zero 196, rejected:wrong_intent 121, refused:news_pause 23 |
| 20261221T153749Z-t20-trace1 | 2.17 | 20 | 16.9 | 47 | 145 | 249 | 3345 | 0 | 23.7 | 55.1 | 0.52 | 4.5 | 58 | filled 919, rejected:crosses_zero 59, rejected:wrong_intent 42, refused:news_pause 11 |
| 20261221T153902Z-t20-trace1 | 1.89 | 20 | 17.2 | 31 | 113 | 181 | 3339 | 0 | 15.4 | 33.9 | 0.33 | 5.0 | 54 | filled 927, rejected:crosses_zero 72, rejected:wrong_intent 41, refused:news_pause 9 |
| 20261221T154016Z-t150-trace1 | 1.08 | 150 | 37.9 | 2459 | 3245 | 3430 | 2326 | 0 | 22.1 | 38.2 | 0.90 | 4.0 | 79 | filled 2126, rejected:wrong_intent 300, rejected:crosses_zero 153, refused:news_pause 17 |
| 20261221T154146Z-t150-trace1 | 1.32 | 150 | 60.8 | 1305 | 1715 | 2521 | 4080 | 0 | 14.0 | 28.6 | 0.96 | 5.4 | 87 | filled 3174, rejected:wrong_intent 301, rejected:crosses_zero 298, refused:news_pause 30 |

##### Where a filled order's lock-held time goes (per run, p50)

| run | held p50 ms | statements after lock | network (trips x idle RTT p50) ms | Postgres execution ms | Node process (rest) ms | Node share |
|---|---:|---:|---:|---:|---:|---:|
| 20261221T153033Z-t20-trace1 | 19.2 | 10 | 2.8 | 1.6 | 14.9 | 0.77 |
| 20261221T153149Z-t150-trace1 | 27.5 | 21 | 7.4 | 1.6 | 18.6 | 0.67 |
| 20261221T153324Z-t150-trace1 | 17.5 | 10 | 3.5 | 1.4 | 12.6 | 0.72 |
| 20261221T153509Z-t60-trace1 | 27.1 | 21 | 7.2 | 1.5 | 18.3 | 0.68 |
| 20261221T153629Z-t60-trace1 | 19.8 | 10 | 3.5 | 1.2 | 15.0 | 0.76 |
| 20261221T153749Z-t20-trace1 | 23.7 | 21 | 6.4 | 1.4 | 15.9 | 0.67 |
| 20261221T153902Z-t20-trace1 | 15.4 | 10 | 2.9 | 1.3 | 11.1 | 0.72 |
| 20261221T154016Z-t150-trace1 | 22.1 | 22 | 6.7 | 1.4 | 14.1 | 0.64 |
| 20261221T154146Z-t150-trace1 | 14.0 | 10 | 3.5 | 1.1 | 9.5 | 0.67 |

##### Round-trip cross-check against pg_stat_statements (stats window: reset before load-test setup, read after the load)

| run | pg advisory-lock calls | traced lock spans | pg calls, all statements | traced round trips in lock spans | pg calls / order | traced in-lock trips / order | outside lock / order | xact_commit |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 20261221T153033Z-t20-trace1 | 1126 | 1126 | 72779 | 13340 | 69.6 | 12.8 | 56.8 | 37236 |
| 20261221T153149Z-t150-trace1 | 2266 | 2266 | 87448 | 49430 | 39.6 | 22.4 | 17.2 | 28408 |
| 20261221T153324Z-t150-trace1 | 3320 | 3320 | 103399 | 38876 | 31.8 | 12.0 | 19.8 | 46471 |
| 20261221T153509Z-t60-trace1 | 2159 | 2159 | 122495 | 48270 | 58.9 | 23.2 | 35.7 | 49415 |
| 20261221T153629Z-t60-trace1 | 2654 | 2654 | 164895 | 32256 | 64.1 | 12.5 | 51.6 | 84763 |
| 20261221T153749Z-t20-trace1 | 1111 | 1111 | 84370 | 24241 | 81.8 | 23.5 | 58.3 | 37659 |
| 20261221T153902Z-t20-trace1 | 1128 | 1128 | 73506 | 13388 | 70.1 | 12.8 | 57.3 | 37785 |
| 20261221T154016Z-t150-trace1 | 2658 | 2658 | 104770 | 58007 | 40.4 | 22.3 | 18.0 | 34572 |
| 20261221T154146Z-t150-trace1 | 3881 | 3881 | 125000 | 45465 | 32.9 | 12.0 | 20.9 | 56940 |

## Baseline, 20 Dec (superseded for comparison)

The host was rebooted between these runs and the A/B above, and the boot/wall clock ratio changed from 1.07 to 1.12 to 1.000. Do not compare the after image with the numbers in this section. Use the interleaved before runs in the A/B section. This section stays as the record behind the decision gate.

### Setup

- Machine: WSL2 (kernel 6.6.87.2), 16 vCPUs, 7.6 GiB RAM, Docker 29.10 (snap). The load generator, the app and Postgres share this machine.
- Image: `tradetech:baseline`, `sha256:4218cb222b05`, server code from commit `f8e98b6` (d6cd286 plus sample timestamps). The harness commits after it change only scripts.
- App settings: production image defaults. `DATABASE_POOL_MAX` is unset, so the pool holds 10 connections. `MARKET_SIGNAL_THROTTLE_MS` is 500 and `TICK_INTERVAL_MS` is 1000.
- Postgres: `postgres:17-alpine`, default settings plus `shared_preload_libraries=pg_stat_statements`, on host port 55499.
- Load: `scripts/loadtest.ts` with 10 stocks. Each team places about one order per second, holds a socket and refetches market and portfolio on each change signal. The host publishes news every 20 seconds.
- Runs: 5 at 20 teams and 5 at 60 teams, interleaved, with tracing on. Then 2 at 60 teams with tracing off, and 1 at 150 teams with tracing on. Every run lasted 60 seconds, connected every socket, made refetches, and had 0 errors.
- Other load: the host's load average before a run was 1.0 to 2.8. Containers from another project (about 20% of one core) ran throughout, and I could not stop them. Interleaving spreads that noise across both team counts.

Each run's digest and small files are under [baseline/](order-lock/baseline/), one folder per run. The raw files are in the archive described under "Raw artifacts". App logs are not committed: they hold only info-level request lines, about 9 MB in all.

### Results

Medians across runs, with the range in brackets. Latencies are in milliseconds.

| Metric | 20 teams (n=5) | 60 teams (n=5) | 150 teams (n=1) |
|---|---|---|---|
| Orders per second | 18.6 [17.7, 18.8] | 44.3 [37.6, 46.5] | 54.6 |
| Order p50 | 42 [37, 47] | 343 [277, 621] | 1917 |
| Order p95 | 106 [99, 133] | 571 [463, 946] | 2359 |
| Order p99 | 160 [125, 247] | 772 [719, 1097] | 3071 |
| Refetch p95 | 106 [99, 119] | 525 [387, 1040] | 3760 |
| Sockets connected | 20 of 20 | 60 of 60 | 150 of 150 |
| Errors | 0 | 0 | 0 |
| Round trips, filled order | 23.1 [23.0, 23.1] | 23.7 [23.7, 23.8] | 23.5 |
| Round trips, rejected order | 14.1 [14.0, 14.1] | 14.6 [14.4, 14.7] | 14.5 |
| Lock held p50, filled | 21.8 [20.7, 23.1] | 21.9 [19.9, 28.5] | 19.4 |
| Lock held p95, filled | 49.2 [43.1, 50.4] | 40.8 [39.7, 42.1] | 32.5 |
| Lock held p50, rejected | 14.3 [14.0, 16.2] | 13.6 [11.9, 16.3] | 12.1 |
| Lock held p95, rejected | 27.6 [25.1, 31.8] | 30.1 [29.7, 32.2] | 21.1 |
| Lock wait p95, filled | 61 [48, 68] | 235 [223, 315] | 221 |
| Pool wait p95, filled | 12.8 [11.0, 18.1] | 142.8 [108.1, 288.4] | 1240 |
| Ticks in the load window | 66 [63, 68] | 66 | 40 |
| Tick held p50 | 24.4 [20.5, 28.6] | 26.7 [24.0, 32.8] | 27.6 |
| Tick held p95 | 44.1 [40.3, 48.3] | 47.3 [41.8, 56.4] | 47.0 |
| Event-loop delay p99 | 4.0 [3.8, 4.5] | 4.7 [3.7, 4.9] | 3.8 |
| Lock utilisation | 0.42 [0.40, 0.45] | 0.94 [0.93, 0.95] | 0.95 |
| App container CPU, median | 47% [45, 50] | 82% [74, 83] | 68% |
| Postgres container CPU, median | 31% [30, 34] | 59% [49, 59] | 38% |
| Load generator CPU | 0.10 cores | 0.14 cores | 0.13 cores |

Outcomes were steady across runs. About 77 to 80% of orders filled. About 10% were refused (`rate_limited`, `news_pause`), and the rest were rejected by rule (`crosses_zero`, `wrong_intent`). The per-run table below has the counts.

Definitions:

- Lock held is the time from the advisory lock being granted to `COMMIT` returning. Lock wait is the `pg_advisory_xact_lock` call. Pool wait is the time from `withRoomLock` being called to the first SQL statement.
- Round trips count every statement sent on the transaction's connection, `BEGIN` and `COMMIT` included.
- Lock utilisation is the sum of lock-held time over every lock transaction that started in the load window, divided by the window's length. The window is scaled to the monotonic clock (see "Numbers to treat with care").
- Trace statistics use only spans that started inside the load test's window. Setup and the ticks after the load are excluded.

### Round-trip cross-check

`pg_stat_statements` counts statements independently of the trace's counting pool. In 10 of 11 traced runs, the `pg_advisory_xact_lock` calls equal the traced lock spans exactly. In the first run, 14 setup spans fell before the stats reset because the wall clock stepped back. Statements that only the order path issues match the load test's outcomes exactly. In the 60-team run `20261220T181842Z`, 2,444 order inserts equal 2,097 filled plus 347 rejected orders. 2,097 position upserts equal the fills. 277 `ROLLBACK`s equal the 231 `rate_limited` plus 46 `news_pause` refusals. 7,528 `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ` statements equal the 7,528 refetches.

Per order, Postgres sees 71 to 79 statements in all at 20 and 60 teams. About 22 of them are inside lock transactions, ticks included. The other 49 to 56 are refetch reads, session lookups and setup.

### Where a filled order's lock-held time goes

The summary splits the held time into three parts:

- Network: the 21 statements after the lock, multiplied by the idle `SELECT 1` round-trip p50 measured on the same network path before each run (0.20 to 0.32 ms).
- Postgres execution: the sum of `pg_stat_statements` mean execution times for those 21 statements.
- The rest: time in the Node process, which covers Prisma, the pg driver, our code, and waiting for the event loop.

| Team count | Held p50 | Network | Postgres execution | Node process | Node share |
|---|---|---|---|---|---|
| 20 (n=5) | 21.8 | 4.6 to 6.7 | 1.2 to 1.3 | 14.8 to 15.8 | 65 to 73% |
| 60 (n=5) | 21.9 | 4.2 to 6.1 | 1.0 to 1.6 | 14.3 to 20.9 | 72 to 74% |

A CPU profile of one 60-team run (tracing off, profiler on, not reported above because profiling slows the server) shows what the Node process spends its time on. The main thread was 73 to 77% busy during the load. Of that busy time, `@prisma/client` took 36%, and the pg driver (`pg`, `pg-protocol`, `pg-pool`, `pg-types`) took about 14%. `@prisma/adapter-pg` and `@prisma/debug` took 3%, and socket writes (`writev`) took 12.5%. Node core took 10%, Fastify 2%, and our trading code 1.3%.

### Decision gate

**The premise holds. Continue with units 2 and 3.** The evidence follows.

- **The lock is busy nearly all the time at 60 teams.** Lock utilisation is 0.94 [0.93, 0.95] at 60 teams and 0.95 at 150 teams, against 0.42 at 20 teams. At 150 teams throughput stops at 54.6 orders per second while order latency reaches 1.9 s. That matches the runbook's ceiling of about 50 orders per second.
- **Statement count explains the held time, at about 1 ms per statement.** A filled order runs 21 statements after the lock and holds it 21.8 ms at p50. A rejected order runs about 12 and holds it about 14 ms. A tick runs about 21 and holds it 24 to 27 ms. Each transaction type costs about 1.0 to 1.3 ms per statement.
- **Most of that millisecond is spent in Node, not on the wire.** The network accounts for about 0.24 ms per statement and Postgres execution for about 0.06 ms. The remaining 0.7 ms is in the Node process. The profile puts Prisma and the pg driver at about half of the main thread's busy time, and the order code at 1.3%. Removing a statement therefore removes its Prisma and driver work as well as its round trip. Units 2 and 3 remove Prisma calls, so they attack the cost that matters. Unit 3's single `$queryRaw` also skips Prisma's per-query result mapping for seven reads.
- **The held time is not event-loop queueing.** Held p50 is the same at 20 teams (app CPU 47%) and 60 teams (app CPU 82%). Event-loop delay p99 stays at 4 to 5 ms.
- **Pool wait and lock wait are the larger part of order latency at 60 teams, but both come from the saturated lock.** At p95, a filled order waits 143 ms for a pool connection and 235 ms for the lock, and holds the lock 41 ms. Orders that queue on the advisory lock keep their pool connection and an open transaction while they wait. The pool wait shows that the 10 connections are contended at 60 teams. That queued orders hold most of them is inferred from the code, not measured. Refetches then wait for connections too: refetch p95 is 525 ms at 60 teams and 3.8 s at 150 teams. A shorter hold time shortens both queues. Unit 4's in-process queue would stop queued orders from holding connections, and it is the next step if refetch latency still matters after units 2 and 3.

The limiter at each team count:

- 20 teams: nothing saturates. The lock is 42% busy, the app container uses 47% CPU, Postgres uses 31%, and the load generator uses 0.1 cores. Latency is the order's own service time (22 ms held, about 70% of it in Node) plus queueing at 42% lock utilisation. Lock wait p95 is 61 ms.
- 60 teams: the room lock, at 94% busy. Its queue fills the connection pool (pool wait p95 143 ms), and refetches wait behind it. The Node main thread is about 75% busy, which makes it the next limiter.
- 150 teams: the room lock, at 95% busy, caps throughput at 54.6 orders per second. Pool wait p95 is 1.24 s, and ticks fall behind. Only 40 ticks started in the 63-second load window, against one per second at 20 and 60 teams.

### Tracing on and off

At 60 teams, the 2 untraced runs had order p95 of 616 and 828 ms and p50 of 315 and 361 ms. The 5 traced runs had p95 571 [463, 946] and p50 343 [277, 621]. Both untraced runs fall inside the traced range, so tracing makes no measurable difference at this run count. The untraced runs ran after the traced ones rather than interleaved with them.

### Numbers to treat with care

- **The monotonic clock on this host runs about 8% fast.** Over 112 seconds of a remote server's time, `performance.now()` advanced 121.4 seconds, a ratio of 1.084 with about 1% error. WSL steps the wall clock back by about 2.4 seconds every 30 seconds to compensate. Every latency here comes from `performance.now()`, so each one is about 8% higher than real time. The bias is the same on both sides only if the clock ratio is the same. Each run records it as the boot/wall clock ratio: 1.072 to 1.118 in the baseline. A reboot can change it, so compare that ratio before you compare an after side.
- `clockDriftMs`, about -3 s in every run, is an artifact of the wall-clock steps. It does not measure the round clock on this host.
- Orders per second divides by wall-clock time, so a clock step can move it by up to about 4%. The load generator also waits for each order before it paces the next one. As a result, orders per second falls when latency rises (37.6 to 46.5 at 60 teams). A faster after side will place more orders per second at the same team count.
- The edges of the load window can shift by up to one clock step, about 2.4 seconds of 60. That bounds the error on lock utilisation at about 4%.
- The fifth 60-team run (`20261220T182615Z`) is slow: order p95 946 ms and 37.6 orders per second. Its idle round-trip probe was also slower (0.29 ms against 0.22 ms), so the whole host was slower during that run. It had no errors and stays in the medians.
- The runbook's 60-team p95 was 455 ms, and this baseline measures 571 [463, 946]. The runbook does not record whether every socket connected. Without sockets there is no refetch load, so the two numbers may not measure the same work.

### Problem found along the way

The production image's entrypoint runs `prisma migrate deploy`, and Prisma downloads its schema engine from `binaries.prisma.sh` in every fresh container. The first baseline attempt failed when DNS lookups for that host failed. A deploy on a host without internet access, or during a DNS outage, would fail the same way. The harness avoids the download: it applies the migration SQL with `psql` and starts the app with `RUN_MIGRATIONS=false`.

### Generated tables

These tables are the output of `node apps/server/scripts/bench-order-lock-summary.ts docs/perf/order-lock/baseline`.

#### Median [min, max] per configuration

| metric | tradetech:baseline, 20 teams, tracing on (n=5) | tradetech:baseline, 60 teams, tracing on (n=5) | tradetech:baseline, 60 teams, tracing off (n=2) | tradetech:baseline, 150 teams, tracing on (n=1) |
|---|---|---|---|---|
| load avg | 1.96 [0.97, 2.81] | 1.63 [1.08, 1.65] | 1.92 [1.92, 2.19] | 2.22 |
| sockets | 20 | 60 | 60 | 150 |
| orders/s | 18.6 [17.7, 18.8] | 44.3 [37.6, 46.5] | 42.6 [42.6, 44.4] | 54.6 |
| order p50 ms | 42 [37, 47] | 343 [277, 621] | 315 [315, 361] | 1917 |
| order p95 ms | 106 [99, 133] | 571 [463, 946] | 616 [616, 828] | 2359 |
| order p99 ms | 160 [125, 247] | 772 [719, 1097] | 878 [878, 1260] | 3071 |
| refetches | 3353 [3340, 3403] | 7528 [4458, 8205] | 6252 [6252, 7396] | 3528 |
| refetch p95 ms | 106 [99, 119] | 525 [387, 1040] | 616 [616, 709] | 3760 |
| errors | 0 | 0 | 0 | 0 |
| filled share | 0.80 [0.76, 0.83] | 0.77 [0.76, 0.78] | 0.75 [0.75, 0.77] | 0.74 |
| refused share | 0.11 [0.07, 0.12] | 0.10 [0.10, 0.12] | 0.11 [0.11, 0.12] | 0.10 |
| clock drift ms | -3014 [-4458, -2957] | -3004 [-3105, -2892] | -3031 [-3031, -3015] | -2858 |
| filled trips | 23.1 [23.0, 23.1] | 23.7 [23.7, 23.8] | n/a | 23.5 |
| filled held p50 | 21.8 [20.7, 23.1] | 21.9 [19.9, 28.5] | n/a | 19.4 |
| filled held p95 | 49.2 [43.1, 50.4] | 40.8 [39.7, 42.1] | n/a | 32.5 |
| filled lock wait p95 | 61 [48, 68] | 235 [223, 315] | n/a | 221 |
| filled pool wait p95 | 12.8 [11.0, 18.1] | 142.8 [108.1, 288.4] | n/a | 1239.9 |
| filled in-tx total p95 | 94 [79, 114] | 375 [330, 584] | n/a | 1431 |
| rejected trips | 14.1 [14.0, 14.1] | 14.6 [14.4, 14.7] | n/a | 14.5 |
| rejected held p50 | 14.3 [14.0, 16.2] | 13.6 [11.9, 16.3] | n/a | 12.1 |
| rejected held p95 | 27.6 [25.1, 31.8] | 30.1 [29.7, 32.2] | n/a | 21.1 |
| ticks | 66 [63, 68] | 66 | 0 | 40 |
| tick held p50 | 24.4 [20.5, 28.6] | 26.7 [24.0, 32.8] | n/a | 27.6 |
| tick held p95 | 44.1 [40.3, 48.3] | 47.3 [41.8, 56.4] | n/a | 47.0 |
| event-loop delay p99 | 4.0 [3.8, 4.5] | 4.7 [3.7, 4.9] | n/a | 3.8 |
| lock utilisation | 0.42 [0.40, 0.45] | 0.94 [0.93, 0.95] | n/a | 0.95 |
| app CPU % median | 47 [45, 50] | 82 [74, 83] | 82 [82, 82] | 68 |
| app CPU % p90 | 59 [56, 66] | 93 [91, 93] | 89 [89, 90] | 85 |
| pg CPU % median | 31 [30, 34] | 59 [49, 59] | 56 [56, 59] | 38 |
| load-gen cores | 0.10 [0.09, 0.11] | 0.14 [0.14, 0.16] | 0.15 [0.15, 0.15] | 0.13 |
| boot/wall clock ratio | 1.079 [1.078, 1.118] | 1.075 [1.072, 1.075] | 1.074 [1.074, 1.075] | 1.104 |

#### Runs

| run | load avg | sockets | orders/s | order p50 ms | order p95 ms | order p99 ms | refetches | errors | filled held p50 | filled held p95 | lock utilisation | event-loop delay p99 | app CPU % median | outcomes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 20261220T181501Z-t20-trace1 | 0.97 | 20 | 17.7 | 37 | 133 | 247 | 3353 | 0 | 21.9 | 50.4 | 0.42 | 4.5 | 50 | filled 896, rejected:crosses_zero 71, refused:rate_limited 58, rejected:wrong_intent 40, refused:news_pause 16 |
| 20261220T181610Z-t60-trace1 | 1.08 | 60 | 43.9 | 348 | 604 | 736 | 7369 | 0 | 22.1 | 41.1 | 0.94 | 4.9 | 82 | filled 2122, refused:rate_limited 243, rejected:crosses_zero 161, rejected:wrong_intent 135, refused:news_pause 43 |
| 20261220T181728Z-t20-trace1 | 1.96 | 20 | 18.8 | 43 | 106 | 160 | 3341 | 0 | 21.1 | 44.3 | 0.40 | 4.2 | 45 | filled 870, refused:rate_limited 119, rejected:crosses_zero 90, rejected:wrong_intent 48, refused:news_pause 16 |
| 20261220T181842Z-t60-trace1 | 1.12 | 60 | 44.3 | 343 | 539 | 792 | 7528 | 0 | 21.9 | 39.7 | 0.94 | 4.7 | 83 | filled 2097, refused:rate_limited 231, rejected:wrong_intent 189, rejected:crosses_zero 158, refused:news_pause 46 |
| 20261220T182000Z-t20-trace1 | 1.66 | 20 | 18.6 | 41 | 101 | 148 | 3388 | 0 | 21.8 | 49.7 | 0.44 | 4.0 | 47 | filled 915, refused:rate_limited 100, rejected:crosses_zero 64, rejected:wrong_intent 40, refused:news_pause 18 |
| 20261220T182112Z-t60-trace1 | 1.64 | 60 | 46.5 | 277 | 463 | 719 | 8205 | 0 | 19.9 | 40.8 | 0.93 | 4.5 | 83 | filled 2164, refused:rate_limited 248, rejected:crosses_zero 220, rejected:wrong_intent 184, refused:news_pause 43 |
| 20261220T182230Z-t20-trace1 | 2.81 | 20 | 18.6 | 42 | 99 | 125 | 3340 | 0 | 20.7 | 43.1 | 0.42 | 3.8 | 45 | filled 905, refused:rate_limited 106, rejected:crosses_zero 63, rejected:wrong_intent 41, refused:news_pause 21 |
| 20261220T182342Z-t60-trace1 | 1.65 | 60 | 45.4 | 292 | 571 | 772 | 7881 | 0 | 20.6 | 39.7 | 0.93 | 4.9 | 81 | filled 2141, refused:rate_limited 231, rejected:crosses_zero 195, rejected:wrong_intent 179, refused:news_pause 47 |
| 20261220T182500Z-t20-trace1 | 2.09 | 20 | 18.4 | 47 | 117 | 176 | 3403 | 0 | 23.1 | 49.2 | 0.45 | 4.0 | 50 | filled 900, refused:rate_limited 110, rejected:crosses_zero 60, rejected:wrong_intent 42, refused:news_pause 14 |
| 20261220T182615Z-t60-trace1 | 1.63 | 60 | 37.6 | 621 | 946 | 1097 | 4458 | 0 | 28.5 | 42.1 | 0.95 | 3.7 | 74 | filled 1813, refused:rate_limited 244, rejected:crosses_zero 174, rejected:wrong_intent 63, refused:news_pause 29 |
| 20261220T182734Z-t60-trace0 | 2.19 | 60 | 42.6 | 361 | 828 | 1260 | 6252 | 0 | n/a | n/a | n/a | n/a | 82 | filled 1965, refused:rate_limited 266, rejected:wrong_intent 179, rejected:crosses_zero 167, refused:news_pause 35 |
| 20261220T182856Z-t60-trace0 | 1.92 | 60 | 44.4 | 315 | 616 | 878 | 7396 | 0 | n/a | n/a | n/a | n/a | 82 | filled 2101, refused:rate_limited 244, rejected:wrong_intent 184, rejected:crosses_zero 152, refused:news_pause 49 |
| 20261220T183014Z-t150-trace1 | 2.22 | 150 | 54.6 | 1917 | 2359 | 3071 | 3528 | 0 | 19.4 | 32.5 | 0.95 | 3.8 | 68 | filled 2553, rejected:wrong_intent 391, refused:rate_limited 300, rejected:crosses_zero 168, refused:news_pause 34 |

#### Where a filled order's lock-held time goes (per run, p50)

| run | held p50 ms | statements after lock | network (trips x idle RTT p50) ms | Postgres execution ms | Node process (rest) ms | Node share |
|---|---:|---:|---:|---:|---:|---:|
| 20261220T181501Z-t20-trace1 | 21.9 | 21 | 5.0 | 1.3 | 15.6 | 0.71 |
| 20261220T181610Z-t60-trace1 | 22.1 | 21 | 5.0 | 1.2 | 15.9 | 0.72 |
| 20261220T181728Z-t20-trace1 | 21.1 | 21 | 5.1 | 1.2 | 14.8 | 0.70 |
| 20261220T181842Z-t60-trace1 | 21.9 | 21 | 5.0 | 1.2 | 15.7 | 0.72 |
| 20261220T182000Z-t20-trace1 | 21.8 | 21 | 4.7 | 1.2 | 15.8 | 0.73 |
| 20261220T182112Z-t60-trace1 | 19.9 | 21 | 4.6 | 1.0 | 14.3 | 0.72 |
| 20261220T182230Z-t20-trace1 | 20.7 | 21 | 4.6 | 1.2 | 14.8 | 0.72 |
| 20261220T182342Z-t60-trace1 | 20.6 | 21 | 4.2 | 1.1 | 15.3 | 0.74 |
| 20261220T182500Z-t20-trace1 | 23.1 | 21 | 6.7 | 1.3 | 15.1 | 0.65 |
| 20261220T182615Z-t60-trace1 | 28.5 | 21 | 6.1 | 1.6 | 20.9 | 0.73 |
| 20261220T183014Z-t150-trace1 | 19.4 | 21 | 6.1 | 1.2 | 12.1 | 0.62 |

#### Round-trip cross-check against pg_stat_statements (stats window: reset before load-test setup, read after the load)

| run | pg advisory-lock calls | traced lock spans | pg calls, all statements | traced round trips in lock spans | pg calls / order | traced in-lock trips / order | outside lock / order | xact_commit |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 20261220T181501Z-t20-trace1 | 1163 | 1149 | 84940 | 24169 | 78.6 | 22.4 | 56.2 | 37805 |
| 20261220T181610Z-t60-trace1 | 2791 | 2791 | 191263 | 59229 | 70.7 | 21.9 | 48.8 | 84731 |
| 20261220T181728Z-t20-trace1 | 1230 | 1230 | 85425 | 24980 | 74.7 | 21.9 | 52.9 | 37853 |
| 20261220T181842Z-t60-trace1 | 2808 | 2808 | 194071 | 59328 | 71.3 | 21.8 | 49.5 | 85710 |
| 20261220T182000Z-t20-trace1 | 1222 | 1222 | 86539 | 25320 | 76.1 | 22.3 | 53.8 | 38254 |
| 20261220T182112Z-t60-trace1 | 2946 | 2946 | 208468 | 61664 | 72.9 | 21.6 | 51.3 | 93213 |
| 20261220T182230Z-t20-trace1 | 1221 | 1221 | 85574 | 25181 | 75.3 | 22.2 | 53.2 | 37803 |
| 20261220T182342Z-t60-trace1 | 2880 | 2880 | 201675 | 60719 | 72.2 | 21.7 | 50.5 | 89783 |
| 20261220T182500Z-t20-trace1 | 1211 | 1211 | 86456 | 25017 | 76.8 | 22.2 | 54.6 | 38517 |
| 20261220T182615Z-t60-trace1 | 2410 | 2410 | 132600 | 50919 | 57.1 | 21.9 | 35.2 | 53840 |
| 20261220T183014Z-t150-trace1 | 3513 | 3513 | 142299 | 72832 | 41.3 | 21.1 | 20.2 | 49585 |

