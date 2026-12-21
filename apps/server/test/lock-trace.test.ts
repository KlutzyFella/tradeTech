import { describe, expect, it } from 'vitest'
import { AppError } from '../src/http/errors.ts'
import { lockTraceSummary, markSpan, startLockTrace, tagLockSpan, traceLock } from '../src/rooms/lock-trace.ts'

describe('room lock trace', () => {
  it('runs the callback untraced until started', async () => {
    expect(await traceLock(async () => 'ok')).toBe('ok')
    expect(lockTraceSummary()).toBeUndefined()
  })

  it('groups committed spans by tag and rolled-back spans by tag and error code, without changing results', async () => {
    const before = Date.now()
    startLockTrace()
    const filled = await traceLock(async () => {
      markSpan('callbackAt')
      markSpan('lockedAt')
      tagLockSpan('order:filled')
      markSpan('fnDoneAt')
      return 'ok'
    })
    const refusal = new AppError(429, 'rate_limited', 'slow down')
    await expect(
      traceLock(async () => {
        tagLockSpan('order')
        throw refusal
      }),
    ).rejects.toBe(refusal)
    await expect(traceLock(async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    await traceLock(async () => 'host write')

    expect(filled).toBe('ok')
    const summary = lockTraceSummary()
    expect(summary?.samples.map((s) => [s.group, s.outcome])).toEqual([
      ['order:filled', 'committed'],
      ['order:rolled_back:rate_limited', 'rolled_back'],
      ['untagged:rolled_back:error', 'rolled_back'],
      ['untagged', 'committed'],
    ])
    for (const s of summary?.samples ?? []) {
      expect(s.heldMs).toBeLessThanOrEqual(s.totalMs)
      expect(s.startedAtMs).toBeGreaterThanOrEqual(before - 1)
      expect(s.startedAtMs).toBeLessThanOrEqual(Date.now())
    }
  })
})
