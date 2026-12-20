# Order lock: time inside the room lock

This page records how long an order holds the per-room lock (ADR 0002), how many SQL round trips it makes there, and what limits order latency. The plan is [docs/plans/order-lock-speedup.md](../plans/order-lock-speedup.md). Both sides of the comparison come from the same harness, and only the image changes.

## How to rerun

Build an image from a commit. The label records which commit the server code came from.

```bash
git archive <ref> | docker build -q --label tradetech.commit=$(git rev-parse <ref>) -t tradetech:<tag> -
```

Run one 60-second load test against that image:

```bash
apps/server/scripts/bench-order-lock.sh --image tradetech:<tag> --teams 60 --seconds 60 --out-root docs/perf/order-lock/<side>
```

Each run starts a fresh Postgres 17 with `pg_stat_statements`, applies the image's migrations, creates the host, and starts the app with `ROOM_LOCK_TRACE=1`. Then it runs `apps/server/scripts/loadtest.ts` and snapshots `pg_stat_statements` and `pg_stat_database`. Last, it stops the app with SIGTERM, which writes the trace, and removes both containers. Pass `--trace 0` to run without tracing. The script's header lists every file a run writes.

Summarise any set of runs:

```bash
node apps/server/scripts/bench-order-lock-summary.ts docs/perf/order-lock/baseline docs/perf/order-lock/<side>
```

The summary groups runs by image, team count and tracing. For the after side, alternate the two images (baseline, after, baseline, after) so drift on the host hits both sides. Check that the boot/wall clock ratio matches the baseline's before you compare latencies (see "Numbers to treat with care").

## Baseline

### Setup

- Machine: WSL2 (kernel 6.6.87.2), 16 vCPUs, 7.6 GiB RAM, Docker 29.10 (snap). The load generator, the app and Postgres share this machine.
- Image: `tradetech:baseline`, `sha256:4218cb222b05`, server code from commit `f8e98b6` (d6cd286 plus sample timestamps). The harness commits after it change only scripts.
- App settings: production image defaults. `DATABASE_POOL_MAX` is unset, so the pool holds 10 connections. `MARKET_SIGNAL_THROTTLE_MS` is 500 and `TICK_INTERVAL_MS` is 1000.
- Postgres: `postgres:17-alpine`, default settings plus `shared_preload_libraries=pg_stat_statements`, on host port 55499.
- Load: `scripts/loadtest.ts` with 10 stocks. Each team places about one order per second, holds a socket and refetches market and portfolio on each change signal. The host publishes news every 20 seconds.
- Runs: 5 at 20 teams and 5 at 60 teams, interleaved, with tracing on. Then 2 at 60 teams with tracing off, and 1 at 150 teams with tracing on. Every run lasted 60 seconds, connected every socket, made refetches, and had 0 errors.
- Other load: the host's load average before a run was 1.0 to 2.8. Containers from another project (about 20% of one core) ran throughout, and I could not stop them. Interleaving spreads that noise across both team counts.

The raw artifacts are under [baseline/](order-lock/baseline/), one folder per run. Trace JSONs are gzipped. App logs are not committed: they hold only info-level request lines, about 9 MB in all.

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

