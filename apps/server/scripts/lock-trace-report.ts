/**
 * Turns ROOM_LOCK_TRACE summary files into markdown tables, one per file.
 *
 *   node scripts/lock-trace-report.ts trace-20.json trace-60.json
 */
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'

interface Quantiles {
  p50: number
  p95: number
  p99: number
  max: number
}

interface GroupStats {
  count: number
  roundTrips: { mean: number; distribution: Record<string, number> }
  poolWaitMs: Quantiles
  lockWaitMs: Quantiles
  heldMs: Quantiles
  totalMs: Quantiles
}

interface Summary {
  window: { startedAt: string; wallMs: number }
  eventLoopDelayMs: { p50: number; p99: number; max: number }
  groups: Record<string, GroupStats>
}

const files = process.argv.slice(2)
if (files.length === 0) {
  console.error('usage: node scripts/lock-trace-report.ts <summary.json>...')
  process.exit(2)
}

const distribution = (d: Record<string, number>): string =>
  Object.entries(d)
    .map(([trips, n]) => `${trips}×${n}`)
    .join(' ')

for (const file of files) {
  const summary = JSON.parse(readFileSync(file, 'utf8')) as Summary
  const { window, eventLoopDelayMs: loop } = summary
  const seconds = window.wallMs / 1000
  console.log(`### ${basename(file)}\n`)
  console.log(`Window ${window.startedAt}, ${seconds.toFixed(1)} s. Event-loop delay p50 ${loop.p50} ms, p99 ${loop.p99} ms, max ${loop.max} ms.\n`)
  console.log('| group | n | per s | round trips mean | round trips (trips×n) | pool wait p50/p95 | lock wait p50/p95/p99 | held p50/p95/p99 | total p50/p95/p99 |')
  console.log('|---|---:|---:|---:|---|---|---|---|---|')
  for (const [group, g] of Object.entries(summary.groups)) {
    const q = (x: Quantiles, all = true): string => (all ? `${x.p50} / ${x.p95} / ${x.p99}` : `${x.p50} / ${x.p95}`)
    console.log(
      `| ${group} | ${g.count} | ${(g.count / seconds).toFixed(1)} | ${g.roundTrips.mean} | ${distribution(g.roundTrips.distribution)} | ${q(g.poolWaitMs, false)} | ${q(g.lockWaitMs)} | ${q(g.heldMs)} | ${q(g.totalMs)} |`,
    )
  }
  console.log('')
}
