#!/usr/bin/env bash
# One order-lock benchmark run against the production image, on a throwaway
# Postgres. Both sides of a before/after comparison run this unchanged; only
# --image differs.
#
#   git archive <ref> | docker build -q --label tradetech.commit=$(git rev-parse <ref>) -t tradetech:<tag> -
#   apps/server/scripts/bench-order-lock.sh --image tradetech:<tag> --teams 60
#
# Per run it writes, under <out-root>/<utc>-t<teams>-trace<0|1>/:
#   meta.json        image, commit label, settings, nproc
#   uptime.txt       load average just before the run
#   rtt-probe.json   SELECT 1 round-trip time from a fresh client on the app's network path, idle
#   loadtest.json    the load test's summary (loadtest.out/.err hold its raw output)
#   loadgen-time.txt the load generator's wall/user/sys seconds
#   pg-stats.json    pg_stat_statements (calls per query) and pg_stat_database for the run
#   timing.json      when the Postgres stats were reset (pg-stats.json has when they were read),
#                    and wall-clock vs boot-clock readings around the load test: their ratio
#                    shows a skewed monotonic clock, which scales every latency number
#   docker-stats.jsonl  container CPU and memory, sampled during the run
#   trace.json.gz    the ROOM_LOCK_TRACE summary with raw samples (tracing on only)
#   app.log.gz       the server's log
#   *.cpuprofile     a V8 CPU profile of the server (--cpu-prof only; profiling slows the
#                    server, so never report latency from a profiled run)
#   digest.json      the per-run statistics that bench-order-lock-summary.ts makes its
#                    tables from, written last (only when the load test succeeded)
#
# To keep a run as evidence in the repo, copy only the small files: meta.json,
# uptime.txt, rtt-probe.json, loadtest.json, loadgen-time.txt, timing.json and
# digest.json.
#
# The out-root defaults to ${XDG_CACHE_HOME:-$HOME/.cache}/tradetech-bench, outside
# the repo. It must be under $HOME when Docker is the snap package (it can
# only mount from there). Uses Docker host networking: the app and Postgres
# listen on localhost ports, so pick free ones with --app-port and --pg-port.
set -euo pipefail

usage() {
  awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"
  echo "Options: --image TAG --teams N [--seconds 60] [--trace 1|0] [--cpu-prof] [--out-root DIR] [--app-port 3100] [--pg-port 55499]"
  exit 2
}

IMAGE=''
TEAMS=''
SECONDS_RUN=60
TRACE=1
OUT_ROOT=''
APP_PORT=3100
PG_PORT=55499
CPU_PROF=0
while [ $# -gt 0 ]; do
  case "$1" in
    --image) IMAGE="$2"; shift 2 ;;
    --teams) TEAMS="$2"; shift 2 ;;
    --seconds) SECONDS_RUN="$2"; shift 2 ;;
    --trace) TRACE="$2"; shift 2 ;;
    --out-root) OUT_ROOT="$2"; shift 2 ;;
    --app-port) APP_PORT="$2"; shift 2 ;;
    --pg-port) PG_PORT="$2"; shift 2 ;;
    --cpu-prof) CPU_PROF=1; shift ;;
    -h|--help) usage ;;
    *) echo "unknown option: $1" >&2; usage ;;
  esac
done
[ -n "$IMAGE" ] && [ -n "$TEAMS" ] || usage
case "$TRACE" in 0|1) ;; *) echo "--trace must be 0 or 1" >&2; exit 2 ;; esac

SERVER_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO_DIR="$(cd "$SERVER_DIR/../.." && pwd)"
OUT_ROOT="${OUT_ROOT:-${XDG_CACHE_HOME:-$HOME/.cache}/tradetech-bench}"
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-t${TEAMS}-trace${TRACE}"
PROFILE_ENV=()
if [ "$CPU_PROF" = 1 ]; then
  RUN_ID="$RUN_ID-cpuprof"
  PROFILE_ENV=(-e 'NODE_OPTIONS=--cpu-prof --cpu-prof-dir=/trace')
fi
OUT="$(mkdir -p "$OUT_ROOT/$RUN_ID" && cd "$OUT_ROOT/$RUN_ID" && pwd)"

PG="ttbench-pg-$$"
APP="ttbench-app-$$"
SAMPLER_PID=''
HOST_EMAIL='bench-host@tradetech.local'
HOST_PASSWORD='bench-host-password-1'
DB_URL="postgresql://postgres:bench@127.0.0.1:${PG_PORT}/tradetech"
BASE_URL="http://localhost:${APP_PORT}"

log() { printf '[bench %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
psql_q() { docker exec "$PG" psql -U postgres -d tradetech -v ON_ERROR_STOP=1 -Atqc "$1"; }

cleanup() {
  [ -n "$SAMPLER_PID" ] && kill "$SAMPLER_PID" 2>/dev/null || true
  docker rm -f "$APP" "$PG" >/dev/null 2>&1 || true
}
trap cleanup EXIT

wait_for() {
  local what="$1" tries="$2"
  shift 2
  for _ in $(seq "$tries"); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  log "timed out waiting for $what"
  return 1
}

if curl -s -o /dev/null "$BASE_URL/health"; then
  log "something already answers on $BASE_URL; pick another --app-port"
  exit 1
fi

log "run $RUN_ID: image $IMAGE, $TEAMS teams, ${SECONDS_RUN}s, trace=$TRACE"
docker run -d --name "$PG" -p "127.0.0.1:${PG_PORT}:5432" \
  -e POSTGRES_PASSWORD=bench -e POSTGRES_DB=tradetech \
  postgres:17-alpine -c shared_preload_libraries=pg_stat_statements >/dev/null
# TCP only opens once initdb's temporary server has gone, so this waits for the real one.
wait_for postgres 60 docker exec "$PG" pg_isready -h 127.0.0.1 -U postgres -d tradetech
psql_q 'CREATE EXTENSION pg_stat_statements'

# `prisma migrate deploy` downloads its schema engine on every fresh container, so a
# flaky network fails the run. Apply the image's own migration SQL in order instead
# (what migrate deploy does), and start the app with RUN_MIGRATIONS=false.
log 'migrating and creating the host account'
docker run --rm --entrypoint sh "$IMAGE" -c \
  'for f in $(ls -d prisma/migrations/*/ | sort); do cat "${f}migration.sql"; done' |
  docker exec -i "$PG" psql -U postgres -d tradetech -v ON_ERROR_STOP=1 -q >/dev/null
docker run --rm --network host --entrypoint node \
  -e DATABASE_URL="$DB_URL" -e NODE_ENV=production -e TRUST_PROXY=false -e HOST_PASSWORD="$HOST_PASSWORD" \
  "$IMAGE" src/cli/create-host.ts "$HOST_EMAIL" >&2

log 'starting the app'
docker run -d --name "$APP" --network host -e RUN_MIGRATIONS=false \
  -e DATABASE_URL="$DB_URL" -e TRUST_PROXY=false -e PORT="$APP_PORT" -e WEB_ORIGIN="$BASE_URL" \
  -e ROOM_LOCK_TRACE="$([ "$TRACE" = 1 ] && echo true || echo false)" -e ROOM_LOCK_TRACE_FILE=/trace/trace.json \
  "${PROFILE_ENV[@]}" \
  -v "$OUT:/trace" "$IMAGE" >/dev/null
wait_for 'app health' 60 curl -sf "$BASE_URL/health"

cat >"$OUT/meta.json" <<EOF
{
  "runId": "$RUN_ID",
  "image": "$IMAGE",
  "imageId": "$(docker image inspect --format '{{.Id}}' "$IMAGE")",
  "commit": "$(docker image inspect --format '{{index .Config.Labels "tradetech.commit"}}' "$IMAGE")",
  "teams": $TEAMS,
  "seconds": $SECONDS_RUN,
  "trace": $TRACE,
  "cpuProfile": $CPU_PROF,
  "databasePoolMax": "image default (DATABASE_POOL_MAX unset)",
  "nproc": $(nproc),
  "startedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF
docker run --rm --network host --entrypoint node -e DATABASE_URL="$DB_URL" "$IMAGE" --input-type=module -e "
  import pg from 'pg'
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  for (let i = 0; i < 100; i++) await client.query('SELECT 1')
  const ms = []
  for (let i = 0; i < 1000; i++) { const t = performance.now(); await client.query('SELECT 1'); ms.push(performance.now() - t) }
  ms.sort((a, b) => a - b)
  const q = (p) => Number(ms[Math.floor(p * ms.length)].toFixed(3))
  console.log(JSON.stringify({ query: 'SELECT 1', n: ms.length, p50: q(0.5), p95: q(0.95), p99: q(0.99) }))
  await client.end()
" >"$OUT/rtt-probe.json"
uptime >"$OUT/uptime.txt"

psql_q 'SELECT pg_stat_statements_reset(); SELECT pg_stat_reset();' >/dev/null
STATS_RESET_AT_MS=$(date +%s%3N)
(
  while true; do
    docker stats --no-stream --format '{{json .}}' "$APP" "$PG" >>"$OUT/docker-stats.jsonl" 2>/dev/null || true
  done
) &
SAMPLER_PID=$!

log 'running the load test'
LOADTEST_STATUS=0
WALL_START_MS=$(date +%s%3N)
BOOT_START_S=$(cut -d' ' -f1 /proc/uptime)
TIMEFORMAT='wall %R user %U sys %S'
{ time (cd "$SERVER_DIR" && BASE_URL="$BASE_URL" HOST_EMAIL="$HOST_EMAIL" HOST_PASSWORD="$HOST_PASSWORD" \
  node scripts/loadtest.ts --teams "$TEAMS" --seconds "$SECONDS_RUN" >"$OUT/loadtest.out" 2>"$OUT/loadtest.err"); } \
  2>"$OUT/loadgen-time.txt" || LOADTEST_STATUS=$?
WALL_END_MS=$(date +%s%3N)
BOOT_END_S=$(cut -d' ' -f1 /proc/uptime)
kill "$SAMPLER_PID" 2>/dev/null || true
SAMPLER_PID=''
cat >"$OUT/timing.json" <<EOF
{
  "statsResetAtMs": $STATS_RESET_AT_MS,
  "loadTestWall": { "startMs": $WALL_START_MS, "endMs": $WALL_END_MS },
  "loadTestBootClock": { "startS": $BOOT_START_S, "endS": $BOOT_END_S }
}
EOF
sed -n '/^{/,$p' "$OUT/loadtest.out" >"$OUT/loadtest.json"

psql_q "SELECT json_build_object(
  'takenAt', now(),
  'database', (SELECT row_to_json(d) FROM (
      SELECT xact_commit, xact_rollback, tup_inserted, tup_updated, tup_fetched, blks_hit, blks_read
      FROM pg_stat_database WHERE datname = 'tradetech') d),
  'statements', (SELECT json_agg(s ORDER BY s.calls DESC) FROM (
      SELECT calls, round(total_exec_time::numeric, 3) AS \"totalExecMs\", rows, query
      FROM pg_stat_statements
      WHERE dbid = (SELECT oid FROM pg_database WHERE datname = 'tradetech')) s)
)" >"$OUT/pg-stats.json"

log 'stopping the app (SIGTERM writes the trace)'
docker stop -t 30 "$APP" >/dev/null
docker logs "$APP" 2>&1 | gzip -9 >"$OUT/app.log.gz"
if [ "$TRACE" = 1 ]; then
  if [ -s "$OUT/trace.json" ]; then
    gzip -9 "$OUT/trace.json"
  else
    log 'no trace file was written'
    [ "$LOADTEST_STATUS" != 0 ] || LOADTEST_STATUS=3
  fi
fi

[ "$LOADTEST_STATUS" != 0 ] || node "$SERVER_DIR/scripts/bench-order-lock-summary.ts" --digest "$OUT" >/dev/null

echo "$OUT"
for f in "$OUT"/*; do echo "  $f"; done
if [ "$LOADTEST_STATUS" != 0 ]; then
  log "load test exited $LOADTEST_STATUS; see $OUT/loadtest.err"
  exit "$LOADTEST_STATUS"
fi
