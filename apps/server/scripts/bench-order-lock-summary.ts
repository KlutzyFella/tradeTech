/**
 * Summarises bench-order-lock.sh runs as markdown: one row per run, then the
 * median and range per (image, teams, tracing) configuration, then the decomposition
 * of the order's lock-held time and the pg_stat_statements cross-check.
 *
 *   node scripts/bench-order-lock-summary.ts docs/perf/order-lock/baseline
 *
 * Arguments are run directories or directories that contain them. Profiled
 * runs (--cpu-prof) are listed but never aggregated. Trace statistics use only
 * spans that started inside the load test's window.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { gunzipSync } from 'node:zlib'

interface Sample {
  group: string
  startedAtMs: number
  poolWaitMs: number
  lockWaitMs: number
  heldMs: number
  totalMs: number
  roundTrips: number
}

interface Trace {
  eventLoopDelayMs: { p50: number; p99: number; max: number }
  statementExamples: Record<string, string[][]>
  samples: Sample[]
}

interface LoadTest {
  teams: number
  load: { startedAt: string; endedAt: string; wallMs: number }
  ordersPerSec: number
  orderLatencyMs: { count: number; p50: number; p95: number; p99: number }
  refetches: number
  refetchLatencyMs: { p95: number }
  sockets: { opened: number; connected: number; connectErrors: number; disconnectsDuringLoad: number }
  outcomes: Record<string, number>
  errors: number
  clockDriftMs: number
}

interface PgStats {
  takenAt: string
  database: { xact_commit: number; xact_rollback: number }
  statements: { calls: number; totalExecMs: string | number; query: string }[]
}

interface Run {
  id: string
  image: string
  teams: number
  traced: boolean
  cpuProfile: boolean
  load1: number
  loadtest: LoadTest
  pg: PgStats
  statsResetAtMs: number
  /** Boot-clock seconds per wall-clock second over the load test; 1 on a healthy clock. */
  clockRatio: number
  rttP50: number
  loadgenCores: number
  appCpu: number[]
  pgCpu: number[]
  trace?: Trace
}

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T

function findRuns(paths: string[]): string[] {
  return paths.flatMap((p) => {
    if (existsSync(join(p, 'meta.json'))) return [p]
    return readdirSync(p)
      .map((name) => join(p, name))
      .filter((child) => statSync(child).isDirectory())
      .flatMap((child) => findRuns([child]))
  })
}

function cpuSeries(dir: string, prefix: string): number[] {
  const file = join(dir, 'docker-stats.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { Name: string; CPUPerc: string })
    .filter((s) => s.Name.startsWith(prefix))
    .map((s) => Number.parseFloat(s.CPUPerc))
}

interface Timing {
  statsResetAtMs: number
  loadTestWall?: { startMs: number; endMs: number }
  loadTestBootClock?: { startS: number; endS: number }
}

function readTiming(file: string): { statsResetAtMs: number; clockRatio: number } {
  const t = readJson<Timing>(file)
  const clockRatio =
    t.loadTestWall && t.loadTestBootClock
      ? ((t.loadTestBootClock.endS - t.loadTestBootClock.startS) * 1000) / (t.loadTestWall.endMs - t.loadTestWall.startMs)
      : NaN
  return { statsResetAtMs: t.statsResetAtMs, clockRatio }
}

function loadRun(dir: string): Run {
  const meta = readJson<{ image: string; teams: number; trace: number; cpuProfile?: number }>(join(dir, 'meta.json'))
  const time = readFileSync(join(dir, 'loadgen-time.txt'), 'utf8').match(/wall ([\d.]+) user ([\d.]+) sys ([\d.]+)/)
  const traceFile = join(dir, 'trace.json.gz')
  return {
    id: basename(dir),
    image: meta.image,
    teams: meta.teams,
    traced: meta.trace === 1,
    cpuProfile: meta.cpuProfile === 1,
    load1: Number(readFileSync(join(dir, 'uptime.txt'), 'utf8').match(/load average: ([\d.]+)/)?.[1] ?? NaN),
    loadtest: readJson<LoadTest>(join(dir, 'loadtest.json')),
    pg: readJson<PgStats>(join(dir, 'pg-stats.json')),
    ...readTiming(join(dir, 'timing.json')),
    rttP50: readJson<{ p50: number }>(join(dir, 'rtt-probe.json')).p50,
    loadgenCores: time ? (Number(time[2]) + Number(time[3])) / Number(time[1]) : NaN,
    appCpu: cpuSeries(dir, 'ttbench-app'),
    pgCpu: cpuSeries(dir, 'ttbench-pg'),
    ...(existsSync(traceFile) ? { trace: JSON.parse(gunzipSync(readFileSync(traceFile)).toString('utf8')) as Trace } : {}),
  }
}

function quantile(xs: readonly number[], p: number): number {
  if (xs.length === 0) return NaN
  const sorted = [...xs].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!
}
const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0)
const fmt = (n: number, digits = 1): string => (Number.isFinite(n) ? n.toFixed(digits) : 'n/a')

/**
 * Collapses Prisma's and pg_stat_statements' spellings of one statement to the same key.
 * pg_stat_statements turns string literals into parameters, as in $queryRaw's 'running'.
 */
const normalise = (sql: string): string =>
  sql
    .replace(/'(?:[^']|'')*'/g, '?')
    .replace(/\$\d+/g, '?')
    .replace(/\b\d+\b/g, '?')
    .replace(/\s+/g, ' ')
    .trim()

function inWindow(run: Run): Sample[] {
  const start = Date.parse(run.loadtest.load.startedAt)
  const end = Date.parse(run.loadtest.load.endedAt)
  return (run.trace?.samples ?? []).filter((s) => s.startedAtMs >= start && s.startedAtMs <= end)
}

function group(samples: readonly Sample[], name: string) {
  const g = samples.filter((s) => s.group === name)
  const q = (k: keyof Sample, p: number) => quantile(g.map((s) => s[k] as number), p)
  return {
    count: g.length,
    roundTrips: g.length ? sum(g.map((s) => s.roundTrips)) / g.length : NaN,
    heldP50: q('heldMs', 50),
    heldP95: q('heldMs', 95),
    lockWaitP95: q('lockWaitMs', 95),
    poolWaitP95: q('poolWaitMs', 95),
    totalP95: q('totalMs', 95),
  }
}

/** Everything the report shows for one run, as numbers, so configurations can be aggregated. */
function metrics(run: Run) {
  const lt = run.loadtest
  const samples = inWindow(run)
  const filled = group(samples, 'order:filled')
  const rejected = group(samples, 'order:rejected')
  const tick = group(samples, 'tick')
  const refused = sum(Object.entries(lt.outcomes).filter(([k]) => k.startsWith('refused:')).map(([, v]) => v))
  return {
    load1: run.load1,
    socketsConnected: lt.sockets.connected,
    ordersPerSec: lt.ordersPerSec,
    orderP50: lt.orderLatencyMs.p50,
    orderP95: lt.orderLatencyMs.p95,
    orderP99: lt.orderLatencyMs.p99,
    refetches: lt.refetches,
    refetchP95: lt.refetchLatencyMs.p95,
    errors: lt.errors,
    filledShare: (lt.outcomes.filled ?? 0) / lt.orderLatencyMs.count,
    refusedShare: refused / lt.orderLatencyMs.count,
    clockDriftMs: lt.clockDriftMs,
    filledRoundTrips: filled.roundTrips,
    filledHeldP50: filled.heldP50,
    filledHeldP95: filled.heldP95,
    filledLockWaitP95: filled.lockWaitP95,
    filledPoolWaitP95: filled.poolWaitP95,
    filledTotalP95: filled.totalP95,
    rejectedRoundTrips: rejected.roundTrips,
    rejectedHeldP50: rejected.heldP50,
    rejectedHeldP95: rejected.heldP95,
    tickCount: tick.count,
    tickHeldP50: tick.heldP50,
    tickHeldP95: tick.heldP95,
    loopDelayP99: run.trace?.eventLoopDelayMs.p99 ?? NaN,
    // heldMs is monotonic-clock time and the window is wall-clock time; scale the window
    // to monotonic time so a skewed clock doesn't inflate utilisation.
    lockUtilisation: run.trace ? sum(samples.map((s) => s.heldMs)) / (lt.load.wallMs * (Number.isFinite(run.clockRatio) ? run.clockRatio : 1)) : NaN,
    appCpuMedian: quantile(run.appCpu, 50),
    appCpuP90: quantile(run.appCpu, 90),
    pgCpuMedian: quantile(run.pgCpu, 50),
    loadgenCores: run.loadgenCores,
    clockRatio: run.clockRatio,
  }
}
type Metrics = ReturnType<typeof metrics>

const COLUMNS: [keyof Metrics, string, number][] = [
  ['load1', 'load avg', 2],
  ['socketsConnected', 'sockets', 0],
  ['ordersPerSec', 'orders/s', 1],
  ['orderP50', 'order p50 ms', 0],
  ['orderP95', 'order p95 ms', 0],
  ['orderP99', 'order p99 ms', 0],
  ['refetches', 'refetches', 0],
  ['refetchP95', 'refetch p95 ms', 0],
  ['errors', 'errors', 0],
  ['filledShare', 'filled share', 2],
  ['refusedShare', 'refused share', 2],
  ['clockDriftMs', 'clock drift ms', 0],
  ['filledRoundTrips', 'filled trips', 1],
  ['filledHeldP50', 'filled held p50', 1],
  ['filledHeldP95', 'filled held p95', 1],
  ['filledLockWaitP95', 'filled lock wait p95', 0],
  ['filledPoolWaitP95', 'filled pool wait p95', 1],
  ['filledTotalP95', 'filled in-tx total p95', 0],
  ['rejectedRoundTrips', 'rejected trips', 1],
  ['rejectedHeldP50', 'rejected held p50', 1],
  ['rejectedHeldP95', 'rejected held p95', 1],
  ['tickCount', 'ticks', 0],
  ['tickHeldP50', 'tick held p50', 1],
  ['tickHeldP95', 'tick held p95', 1],
  ['loopDelayP99', 'event-loop delay p99', 1],
  ['lockUtilisation', 'lock utilisation', 2],
  ['appCpuMedian', 'app CPU % median', 0],
  ['appCpuP90', 'app CPU % p90', 0],
  ['pgCpuMedian', 'pg CPU % median', 0],
  ['loadgenCores', 'load-gen cores', 2],
  ['clockRatio', 'boot/wall clock ratio', 3],
]

function configKey(run: Run): string {
  return `${run.image}, ${run.teams} teams, tracing ${run.traced ? 'on' : 'off'}`
}

function printAggregate(runs: Run[]): void {
  const byConfig = new Map<string, Metrics[]>()
  for (const run of runs.filter((r) => !r.cpuProfile)) byConfig.set(configKey(run), [...(byConfig.get(configKey(run)) ?? []), metrics(run)])
  const configs = [...byConfig.keys()]
  console.log('## Median [min, max] per configuration\n')
  console.log(`| metric | ${configs.map((c) => `${c} (n=${byConfig.get(c)!.length})`).join(' | ')} |`)
  console.log(`|---|${configs.map(() => '---').join('|')}|`)
  for (const [key, label, digits] of COLUMNS) {
    const cells = configs.map((c) => {
      const xs = byConfig.get(c)!.map((m) => m[key]).filter(Number.isFinite)
      if (xs.length === 0) return 'n/a'
      const lo = Math.min(...xs)
      const hi = Math.max(...xs)
      return lo === hi ? fmt(lo, digits) : `${fmt(quantile(xs, 50), digits)} [${fmt(lo, digits)}, ${fmt(hi, digits)}]`
    })
    console.log(`| ${label} | ${cells.join(' | ')} |`)
  }
  console.log('')
}

function printRuns(runs: Run[]): void {
  console.log('## Runs\n')
  const keys: (keyof Metrics)[] = ['load1', 'socketsConnected', 'ordersPerSec', 'orderP50', 'orderP95', 'orderP99', 'refetches', 'errors', 'filledHeldP50', 'filledHeldP95', 'lockUtilisation', 'loopDelayP99', 'appCpuMedian']
  console.log(`| run | ${keys.map((k) => COLUMNS.find(([c]) => c === k)![1]).join(' | ')} | outcomes |`)
  console.log(`|---|${keys.map(() => '---:').join('|')}|---|`)
  for (const run of runs) {
    const m = metrics(run)
    const outcomes = Object.entries(run.loadtest.outcomes)
      .map(([k, v]) => `${k} ${v}`)
      .join(', ')
    console.log(`| ${run.id} | ${keys.map((k) => fmt(m[k], COLUMNS.find(([c]) => c === k)![2])).join(' | ')} | ${outcomes} |`)
  }
  console.log('')
}

/**
 * Splits a filled order's lock-held time into network round trips (idle SELECT 1
 * probe x statements after the lock), Postgres execution (pg_stat_statements mean
 * per statement of the traced filled order), and the rest, which is time in the
 * Node process: Prisma, our code, and waiting for the event loop.
 */
function printHeldDecomposition(runs: Run[]): void {
  console.log('## Where a filled order\'s lock-held time goes (per run, p50)\n')
  console.log('| run | held p50 ms | statements after lock | network (trips x idle RTT p50) ms | Postgres execution ms | Node process (rest) ms | Node share |')
  console.log('|---|---:|---:|---:|---:|---:|---:|')
  for (const run of runs.filter((r) => r.trace && !r.cpuProfile)) {
    const example = run.trace!.statementExamples['order:filled']?.[0]
    if (!example) continue
    const afterLock = example.slice(example.findIndex((s) => s.includes('pg_advisory_xact_lock')) + 1)
    const meanExec = new Map(run.pg.statements.map((s) => [normalise(s.query), Number(s.totalExecMs) / s.calls]))
    const execMs = sum(afterLock.map((s) => meanExec.get(normalise(s)) ?? 0))
    const unmatched = afterLock.filter((s) => !meanExec.has(normalise(s))).length
    const held = group(inWindow(run), 'order:filled').heldP50
    const network = afterLock.length * run.rttP50
    const rest = held - network - execMs
    console.log(
      `| ${run.id} | ${fmt(held)} | ${afterLock.length}${unmatched ? ` (${unmatched} unmatched)` : ''} | ${fmt(network)} | ${fmt(execMs)} | ${fmt(rest)} | ${fmt(rest / held, 2)} |`,
    )
  }
  console.log('')
}

/** Independent count from Postgres versus what the counting pool attributed to lock spans. */
function printCrossCheck(runs: Run[]): void {
  console.log('## Round-trip cross-check against pg_stat_statements (stats window: reset before load-test setup, read after the load)\n')
  console.log('| run | pg advisory-lock calls | traced lock spans | pg calls, all statements | traced round trips in lock spans | pg calls / order | traced in-lock trips / order | outside lock / order | xact_commit |')
  console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|')
  for (const run of runs.filter((r) => r.trace && !r.cpuProfile)) {
    const end = Date.parse(run.pg.takenAt)
    const spans = run.trace!.samples.filter((s) => s.startedAtMs >= run.statsResetAtMs && s.startedAtMs <= end)
    const lockCalls = sum(run.pg.statements.filter((s) => s.query.includes('pg_advisory_xact_lock')).map((s) => s.calls))
    const allCalls = sum(run.pg.statements.map((s) => s.calls))
    const traced = sum(spans.map((s) => s.roundTrips))
    const orders = run.loadtest.orderLatencyMs.count
    console.log(
      `| ${run.id} | ${lockCalls} | ${spans.length} | ${allCalls} | ${traced} | ${fmt(allCalls / orders)} | ${fmt(traced / orders)} | ${fmt((allCalls - traced) / orders)} | ${run.pg.database.xact_commit} |`,
    )
  }
  console.log('')
}

const args = process.argv.slice(2)
if (args.length === 0) {
  console.error('usage: node scripts/bench-order-lock-summary.ts <run dir or parent dir>...')
  process.exit(2)
}
const runs = findRuns(args)
  .map(loadRun)
  .sort((a, b) => a.id.localeCompare(b.id))
printAggregate(runs)
printRuns(runs)
printHeldDecomposition(runs)
printCrossCheck(runs)
