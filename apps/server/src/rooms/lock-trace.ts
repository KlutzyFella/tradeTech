import { AsyncLocalStorage } from 'node:async_hooks'
import { writeFileSync } from 'node:fs'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import pg from 'pg'
import { AppError } from '../http/errors.ts'

/**
 * Opt-in tracing of the room writer (ROOM_LOCK_TRACE=1). Each withRoomLock
 * transaction gets a span; the counting pg pool attributes every SQL statement
 * sent on its connection, BEGIN and COMMIT included, to the open span. Stats
 * stay in memory and are written once at shutdown, never inside the lock.
 */

export type LockLabel = 'order' | 'tick' | 'round' | 'news' | 'host'

interface Span {
  readonly label: LockLabel
  readonly startAt: number
  readonly startedAtMs: number
  firstSqlAt?: number
  callbackAt?: number
  lockedAt?: number
  fnDoneAt?: number
  roundTrips: number
  detail?: string
  readonly statements: string[]
}

export interface LockSample {
  readonly group: string
  /**
   * Wall-clock start (epoch ms), so a report can keep only the load window. Taken from
   * Date.now(), not timeOrigin + performance.now(): when the monotonic clock is skewed
   * (it runs fast under some WSL2 hosts, which step the wall clock back), the two drift
   * apart by seconds, and the load test's window is in wall-clock time.
   */
  readonly startedAtMs: number
  readonly outcome: 'committed' | 'rolled_back'
  readonly poolWaitMs: number
  readonly beginMs: number
  readonly lockWaitMs: number
  readonly workMs: number
  readonly commitMs: number
  readonly heldMs: number
  readonly totalMs: number
  readonly roundTrips: number
}

const STATEMENT_EXAMPLES_PER_GROUP = 2
/** The histogram records each full sampling interval, so delay is the value minus this. */
const LOOP_SAMPLE_MS = 10

interface TraceState {
  readonly startedAt: Date
  readonly loopDelay: ReturnType<typeof monitorEventLoopDelay>
  readonly samples: LockSample[]
  readonly examples: Map<string, string[][]>
}

const spans = new AsyncLocalStorage<Span>()
let state: TraceState | undefined

export function startLockTrace(): void {
  const loopDelay = monitorEventLoopDelay({ resolution: LOOP_SAMPLE_MS })
  loopDelay.enable()
  state = { startedAt: new Date(), loopDelay, samples: [], examples: new Map() }
}

/** Runs `run` inside a traced span when tracing is on; otherwise just runs it. */
export function traceLock<T>(label: LockLabel, run: (span: Span | undefined) => Promise<T>): Promise<T> {
  if (!state) return run(undefined)
  const span: Span = { label, startAt: performance.now(), startedAtMs: Date.now(), roundTrips: 0, statements: [] }
  return spans.run(span, async () => {
    try {
      const result = await run(span)
      record(span, undefined)
      return result
    } catch (error: unknown) {
      record(span, error)
      throw error
    }
  })
}

export function markSpan(span: Span | undefined, point: 'callbackAt' | 'lockedAt' | 'fnDoneAt'): void {
  if (span) span[point] = performance.now()
}

/** Splits a label's samples by what happened, e.g. order:filled vs order:rejected. */
export function tagLockSpan(detail: string): void {
  const span = spans.getStore()
  if (span) span.detail = detail
}

function record(span: Span, error: unknown): void {
  try {
    const endAt = performance.now()
    const at = (t: number | undefined): number => t ?? endAt
    const code = error === undefined ? undefined : error instanceof AppError ? error.code : 'error'
    const group = [span.label, code === undefined ? span.detail : `rolled_back:${code}`].filter(Boolean).join(':')
    const firstSqlAt = at(span.firstSqlAt)
    const lockedAt = at(span.lockedAt)
    state?.samples.push({
      group,
      startedAtMs: span.startedAtMs,
      outcome: error === undefined ? 'committed' : 'rolled_back',
      poolWaitMs: firstSqlAt - span.startAt,
      beginMs: at(span.callbackAt) - firstSqlAt,
      lockWaitMs: lockedAt - at(span.callbackAt),
      workMs: at(span.fnDoneAt) - lockedAt,
      commitMs: endAt - at(span.fnDoneAt),
      heldMs: endAt - lockedAt,
      totalMs: endAt - span.startAt,
      roundTrips: span.roundTrips,
    })
    const examples = state?.examples.get(group) ?? []
    if (examples.length < STATEMENT_EXAMPLES_PER_GROUP) state?.examples.set(group, [...examples, span.statements])
  } catch {
    // Tracing must never break the order path.
  }
}

function countStatement(query: unknown): void {
  const span = spans.getStore()
  if (!span) return
  span.firstSqlAt ??= performance.now()
  span.roundTrips += 1
  const text = typeof query === 'string' ? query : (query as { text?: unknown } | null)?.text
  span.statements.push(typeof text === 'string' ? text : '?')
}

/** A pg pool whose connections count every statement sent inside a traced span. */
export function countingPool(config: pg.PoolConfig): pg.Pool {
  const pool = new pg.Pool(config)
  pool.on('connect', (client) => {
    const query = client.query.bind(client) as (...args: unknown[]) => unknown
    ;(client as { query: unknown }).query = (...args: unknown[]) => {
      countStatement(args[0])
      return query(...args)
    }
  })
  return pool
}

const PHASES = ['poolWaitMs', 'beginMs', 'lockWaitMs', 'workMs', 'commitMs', 'heldMs', 'totalMs'] as const

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!
}

const round2 = (n: number): number => Math.round(n * 100) / 100

function groupStats(samples: readonly LockSample[]) {
  const phases = Object.fromEntries(
    PHASES.map((phase) => {
      const sorted = samples.map((s) => s[phase]).sort((a, b) => a - b)
      return [phase, { p50: round2(percentile(sorted, 50)), p95: round2(percentile(sorted, 95)), p99: round2(percentile(sorted, 99)), max: round2(sorted.at(-1) ?? 0) }]
    }),
  )
  const roundTripCounts: Record<string, number> = {}
  for (const s of samples) roundTripCounts[s.roundTrips] = (roundTripCounts[s.roundTrips] ?? 0) + 1
  const totalRoundTrips = samples.reduce((sum, s) => sum + s.roundTrips, 0)
  return { count: samples.length, roundTrips: { mean: round2(totalRoundTrips / samples.length), distribution: roundTripCounts }, ...phases }
}

export function lockTraceSummary() {
  if (!state) return undefined
  const endedAt = new Date()
  const byGroup = new Map<string, LockSample[]>()
  for (const s of state.samples) byGroup.set(s.group, [...(byGroup.get(s.group) ?? []), s])
  const ms = (ns: number): number => round2(Math.max(0, ns / 1e6 - LOOP_SAMPLE_MS))
  return {
    window: { startedAt: state.startedAt.toISOString(), endedAt: endedAt.toISOString(), wallMs: endedAt.getTime() - state.startedAt.getTime() },
    eventLoopDelayMs: {
      p50: ms(state.loopDelay.percentile(50)),
      p99: ms(state.loopDelay.percentile(99)),
      max: ms(state.loopDelay.max),
      mean: ms(state.loopDelay.mean),
    },
    groups: Object.fromEntries([...byGroup].sort(([a], [b]) => a.localeCompare(b)).map(([group, samples]) => [group, groupStats(samples)])),
    statementExamples: Object.fromEntries(state.examples),
    samples: state.samples,
  }
}

/** Writes the summary to `file`, or stdout when unset. Called once at shutdown. */
export function writeLockTraceSummary(file: string | undefined): void {
  const summary = lockTraceSummary()
  if (!summary) return
  state?.loopDelay.disable()
  const json = JSON.stringify(summary, null, 2)
  if (file) writeFileSync(file, `${json}\n`)
  else process.stdout.write(`${json}\n`)
}
