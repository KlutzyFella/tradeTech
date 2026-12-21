# Operator runbook

How to deploy TradeTech and run a live event. The baseline is 20 teams for one hour. Everything below scales with configuration.

## Deploy on Railway

1. Create a project with a **PostgreSQL** database (`railway add --database postgres`) and a service from this repo with **Root Directory `/`**.
   Service settings live in [`.railway/railway.ts`](../.railway/railway.ts) (Railway infrastructure-as-code, scoped to this service only):
   the Dockerfile build, entrypoint start command, `/health` check and watch paths. Preview with `railway config plan`, apply with `railway config apply`.
   Do not use the dashboard's auto-detected monorepo services (separate `web`/`server` with `pnpm` commands): the server image serves the web app itself.
2. Set these service variables:

   | Variable | Value |
   |---|---|
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (Railway reference: private network, direct connection) |
   | `WEB_ORIGIN` | `https://<your-domain>`: the exact public URL teams open |
   | `TRUST_PROXY` | `true`. Railway terminates TLS in front of the app. **Required:** the server refuses to start in production without it, because getting it wrong makes every team share one IP in the login limiter. |

   Railway sets `PORT` itself. Migrations run automatically at start (`RUN_MIGRATIONS=true`). Use the database's **direct** connection URL, not a pooler (PgBouncer) URL: migrations need session-level locks.
3. Generate a domain, deploy, and check `https://<your-domain>/health` returns `{"status":"ok"}`.
4. Create a host account from a Railway shell (or locally, with the production `DATABASE_URL`):
   ```bash
   pnpm --filter @tradetech/server create-host organiser@example.com
   ```
   The password is printed once. Never use the development host `host-password-1` in production.
5. Leave sleeping off and keep one replica. A live round must never scale to zero.
6. Make the service domain's **target port** match `PORT` (3000): `railway domain update <domain> --port 3000`.

## Moving to Fly.io

The same image runs unchanged. `fly launch --no-deploy --copy-config` uses `fly.toml`. Then set `DATABASE_URL` and `WEB_ORIGIN` with `fly secrets set`, and run `fly deploy`. `fly.toml` already keeps one machine always running.

## Scaling knobs

| Setting | Default | When to change |
|---|---|---|
| `DATABASE_POOL_MAX` | 10 | More concurrent readers per instance; keep under the database's connection limit. |
| `MARKET_SIGNAL_THROTTLE_MS` | 500 | Lower for snappier price refresh with few teams; raise for very large rooms. |
| `TICK_INTERVAL_MS` | 1000 | The clock granularity. Rarely worth changing. |
| `LOGIN_RATE_LIMIT_MAX` | 10/min per IP and account | Raise for venues with many retries. |
| `PREVIEW_RATE_LIMIT_PER_SEC` | 10 per team | Order-estimate requests. |
| `REDIS_URL` | unset | **Required** when running more than one instance, so live signals reach every instance's sockets. Without it, extra replicas fail silently: teams connected to another instance miss price updates. |
| `ROOM_LOCK_TRACE` | false | Benchmarks only. Set to `true` to time every room-lock transaction and count its SQL round trips. It keeps every sample in memory until shutdown, so never set it in production. |
| `ROOM_LOCK_TRACE_FILE` | unset | Where the lock trace's JSON goes at shutdown when `ROOM_LOCK_TRACE` is on. Stdout when unset. |

Measured capacity (60 s load tests, every team placing about one order per second, the maximum the rules allow; production image on a developer laptop, 21 Dec, commit `fe3d647`):

| Teams per room | Orders/s | Order p50 | Order p95 | Errors | Clock drift |
|---|---|---|---|---|---|
| 20 | 17 | 27 ms | 71 ms | 0 | under 35 ms |
| 60 | 49 | 63 ms | 213 ms | 0 | under 35 ms |
| 150 | 51 to 61 (saturated) | 1.3 to 1.7 s | 1.7 to 2.2 s | 0 | under 35 ms |

The 20- and 60-team rows are medians of 4 and 5 runs. The 150-team row is 2 runs on a busier host. At 60 teams the order rate is the load test's own pacing limit, not the server's.

The ceiling is still the per-room single writer (ADR 0002): about 50 to 60 orders/s per room. Rooms are independent of each other. A filled order now sends 12 statements inside the lock instead of 23 and holds it about 11 ms at p50. Most of that hold is time in the Node process, not network or Postgres. That time is Prisma, the pg driver, and other requests that share the event loop. At 60 teams the lock is 66% busy, and in a profiled run the Node main thread was 85% busy, so the Node process saturates first. Extra cores won't help, because both the lock and the main thread do one thing at a time. The before and after numbers and the limiter evidence are in [docs/perf/order-lock.md](perf/order-lock.md). Re-measure with the command below (it refuses non-local targets without `--i-know-this-writes-data`, because it creates a room and teams):
```bash
BASE_URL=https://<domain> HOST_EMAIL=... HOST_PASSWORD=... pnpm --filter @tradetech/server loadtest --teams 60 --seconds 60
```
To compare two builds on one machine, use `apps/server/scripts/bench-order-lock.sh` as described in that page.

## Suggested one-hour format (20 teams)

| Segment | Minutes |
|---|---|
| Briefing: rules, the scoring rule (liquidation value), and how shorting works | 5 |
| Practice round, then **Reset practice** | 10 |
| **Go live**, then 3 scored rounds of 12 minutes with 2-minute breaks | 40 |
| **Close the event**, results, and exports | 5 |

Prepare 6–10 news items per scored hour in advance (blueprint §5). Schedule them with the news desk's "At round minute" field, and keep a few drafts for unscheduled moments.

## Editing rules and stocks

All edits are on the **Setup** tab.

- **Rules** (spread, fee, limits, margin, the pause after news, and the order interval) use plain units: percentages, multiples and seconds. You can edit them in draft and practice. They lock once the event goes live, so every scored trade uses the same rules.
- **Stocks:** click **Edit** next to a stock.
  - The name, sector and profile can change at any time until the event closes.
  - Depth, sensitivity, band, borrow pool and shorting can change in draft and practice. The borrow pool can't go below the shares currently lent.
  - The opening price can only change in draft, because it resets the stock's price.
  - **Remove** appears only in draft, and is refused while a draft news item still moves that stock.
- The ticker can never change, because history, news and templates refer to it.

## Templates: reusing an event

- **Save:** in the event sidebar, click **Save as template**. It saves the starting cash, rules, stocks and every news item with its price moves and planned minute. Teams, trades and results are never saved.
- **Reuse:** on the events screen, choose the template under **Start from** when creating an event. The stocks and rules are copied, and the news arrives as drafts. A draft that had a schedule shows "planned for minute N". Once a round exists, click **Schedule for minute N** on each one. Then add the teams.
- **Move between accounts or deployments:** click **Download** next to a template, and **Import file** on the other side. Files are checked before upload, so a mistyped ticker in a news item is reported by name.
- Deleting a template never affects events already made from it.

## The venue screen

In the host console, open the event and click **Open projector view** in the sidebar. A new window opens at `/projector/<event id>`. Drag it to the projector or second display and click **Full screen**.

- It shows the event name and status, a giant round clock, a market board with mini price charts, the latest headline (it flashes once when news breaks), and how to join: the site address and room code.
- The leaderboard appears only after **Standings → Show leaderboard to teams**. After **Close the event**, it shows the final results.
- It is built from a public-only snapshot: draft news, the private price moves and team logins never reach it. It updates every 2 seconds and needs the host signed in on that browser.

## During the event

- **Watching the room:** open the **Monitor** tab. It shows who is online, each team's last order and value, and the latest orders, including rejections and their reasons.
  - **Margin:** teams near a forced close-out ("Near margin", under 1.1×) or past it ("Below margin", under 1×) are listed first, and the Monitor tab shows an alert count from anywhere in the console. While any team is below margin, a strip at the top of every tab says so, and a toast appears when a team's margin gets worse.
  - A close-out waits while the stock is halted. Reopen the stock to let it run; it appears in the feed as **Margin close-out**.
- **A team says they don't understand scoring:** point them to the **?** button in their header, which opens the event's rules. It also opens automatically the first time a team signs in on a device.
- **Server restarted mid-round:** the round comes back **paused** (downtime never counts as active time). Check the market on Control, then press **Resume**.
- **A stock behaves strangely:** **Halt** it on Control. When reopening, choose whether to re-centre its band on the current price.
- **News crossed a band:** the stock halts automatically (shown as "Halted: band"). Reopen it, usually re-centring the band.
- **A team is locked out:** Setup → **Reset password**. This signs them out everywhere.
- **Collusion or rule-breaking:** Setup → **Disqualify** with a reason. Their trades stay on record, but they are never ranked.
- **Disputes afterwards:** Standings → download **Orders**, **Cash ledger** and **News log**. Forced margin closes are marked `liquidation` in the orders file.
