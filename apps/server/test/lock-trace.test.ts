import { describe, expect, it } from 'vitest'
import { AppError } from '../src/http/errors.ts'
import { lockTraceSummary, markSpan, startLockTrace, tagLockSpan, traceLock } from '../src/rooms/lock-trace.ts'

describe('room lock trace', () => {
  it('runs the callback untraced until started', async () => {
    expect(await traceLock('order', async (span) => (span === undefined ? 'untraced' : 'traced'))).toBe('untraced')
    expect(lockTraceSummary()).toBeUndefined()
  })

  it('groups committed spans by tag and rolled-back spans by error code, without changing results', async () => {
    const before = Date.now()
    startLockTrace()
    const filled = await traceLock('order', async (span) => {
      markSpan(span, 'callbackAt')
      markSpan(span, 'lockedAt')
      tagLockSpan('filled')
      markSpan(span, 'fnDoneAt')
      return 'ok'
    })
    const refusal = new AppError(429, 'rate_limited', 'slow down')
    await expect(traceLock('order', async () => Promise.reject(refusal))).rejects.toBe(refusal)
    await expect(traceLock('tick', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')

    expect(filled).toBe('ok')
    const summary = lockTraceSummary()
    expect(Object.keys(summary?.groups ?? {})).toEqual(['order:filled', 'order:rolled_back:rate_limited', 'tick:rolled_back:error'])
    expect(summary?.samples.map((s) => s.outcome)).toEqual(['committed', 'rolled_back', 'rolled_back'])
    for (const s of summary?.samples ?? []) {
      expect(s.heldMs).toBeLessThanOrEqual(s.totalMs)
      expect(s.startedAtMs).toBeGreaterThanOrEqual(before - 1)
      expect(s.startedAtMs).toBeLessThanOrEqual(Date.now())
    }
  })
})
