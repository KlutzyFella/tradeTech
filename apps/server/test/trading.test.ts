import { randomUUID } from 'node:crypto'
import type { PlaceOrder } from '@tradetech/contracts'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { tickRoom } from '../src/rounds/ticker.ts'
import { loadOrderInputs } from '../src/trading/order-inputs.ts'
import { placeOrder } from '../src/trading/order-service.ts'
import { buildTestApp, DEEP_STOCK, order, resetDatabase, roundAction, setupRoom, THIN_STOCK } from './helpers.ts'

let app: FastifyInstance

beforeAll(async () => {
  app = await buildTestApp()
})
afterAll(async () => {
  await app.close()
})
beforeEach(async () => {
  await resetDatabase(app)
})

const STARTING_PAISE = 100_000_000

async function portfolio(team: Record<string, string>) {
  const response = await app.inject({ method: 'GET', url: '/api/portfolio', cookies: team })
  return response.json().data
}

const sum = (values: readonly bigint[]): bigint => values.reduce((a, b) => a + b, 0n)

/**
 * Reads a room back from the database and checks what every fill must keep,
 * however many orders raced: cash, positions and borrow agree with
 * the fills; sequences and offsets have no gaps; each fill posted exactly one
 * ledger entry, one quote event and one price point.
 */
async function expectConsistentBooks(roomId: string): Promise<{ filled: number; rejected: number }> {
  const id = BigInt(roomId)
  const where = { roomId: id }
  const [room, teams, stocks, orders, ledger, positions, events, prices] = await Promise.all([
    app.db.room.findUniqueOrThrow({ where: { id } }),
    app.db.team.findMany({ where }),
    app.db.stock.findMany({ where }),
    app.db.order.findMany({ where, orderBy: { acceptSeq: 'asc' } }),
    app.db.ledgerEntry.findMany({ where }),
    app.db.position.findMany({ where }),
    app.db.roomEvent.findMany({ where, orderBy: { offset: 'asc' } }),
    app.db.pricePoint.findMany({ where, orderBy: { id: 'asc' } }),
  ])
  const filled = orders.filter((o) => o.status === 'filled')

  expect(orders.map((o) => o.acceptSeq)).toEqual(orders.map((_, i) => BigInt(i + 1)))
  expect(room.nextOrderSeq).toBe(BigInt(orders.length + 1))
  expect(events.map((e) => e.offset)).toEqual(events.map((_, i) => BigInt(i)))
  expect(room.nextEventOffset).toBe(BigInt(events.length))

  for (const team of teams) {
    const mine = ledger.filter((l) => l.teamId === team.id)
    expect(sum(mine.map((l) => l.amountPaise))).toBe(team.cashPaise)
    const fillCash = filled.filter((o) => o.teamId === team.id).map((o) => -o.costPaise!)
    expect(team.cashPaise).toBe(room.startingCashPaise + sum(fillCash))
    for (const stock of stocks) {
      const held = positions.find((p) => p.teamId === team.id && p.stockId === stock.id)?.quantity ?? 0
      const traded = filled.filter((o) => o.teamId === team.id && o.stockId === stock.id).reduce((q, o) => q + o.quantity, 0)
      expect(held).toBe(traded)
    }
  }

  const postings = ledger.filter((l) => l.cause === 'fill' || l.cause === 'liquidation')
  expect(postings).toHaveLength(filled.length)
  const unmatched = [...prices]
  for (const o of filled) {
    const [posting, ...extra] = postings.filter((l) => l.orderId === o.id)
    expect(extra).toEqual([])
    expect(posting).toMatchObject({
      teamId: o.teamId,
      amountPaise: -o.costPaise!,
      cause: o.requestHash === 'liquidation' ? 'liquidation' : 'fill',
    })
    const quote = events.find((e) => e.offset === posting!.eventOffset)
    expect(quote).toMatchObject({ type: 'quote', payload: { stockId: o.stockId.toString() } })
    const mid = (quote!.payload as { mid: number }).mid
    const point = unmatched.findIndex((p) => p.stockId === o.stockId && Math.abs(p.mid - mid) < 1e-9)
    expect(point, `price point for order ${o.acceptSeq}`).toBeGreaterThanOrEqual(0)
    unmatched.splice(point, 1)
  }

  for (const stock of stocks) {
    const shortHeld = positions.filter((p) => p.stockId === stock.id && p.quantity < 0).reduce((q, p) => q - p.quantity, 0)
    expect(stock.borrowUsed).toBe(shortHeld)
  }
  return { filled: filled.length, rejected: orders.length - filled.length }
}

describe('placing orders', () => {
  it('fills the worked-example buy and persists cash, position, ledger and the new quote', async () => {
    const { teams, stocks } = await setupRoom(app)
    const response = await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload: order(stocks.THIN!, 'buy', 1000) })

    expect(response.statusCode).toBe(200)
    expect(response.json().data).toMatchObject({ replayed: false, order: { status: 'filled', cashDeltaPaise: -10_065_243 } })

    const book = await portfolio(teams[0]!)
    expect(book.cashPaise).toBe(STARTING_PAISE - 10_065_243)
    expect(book.positions).toMatchObject([{ ticker: 'THIN', quantity: 1000, costBasisPaise: 10_065_243 }])

    const market = (await app.inject({ method: 'GET', url: '/api/market', cookies: teams[0]! })).json().data
    expect(market.stocks.find((s: { ticker: string }) => s.ticker === 'THIN').mid).toBeCloseTo(101.005017, 6)
    expect(await app.db.ledgerEntry.count({ where: { cause: 'fill' } })).toBe(1)
  })

  it('executes a duplicate request once and replays the stored result', async () => {
    const { teams, stocks } = await setupRoom(app)
    const payload = order(stocks.THIN!, 'buy', 100)
    const first = await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload })
    const retry = await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload })

    expect(retry.statusCode).toBe(200)
    expect(retry.json().data.replayed).toBe(true)
    expect(retry.json().data.order.id).toBe(first.json().data.order.id)
    expect(await app.db.order.count()).toBe(1)
    expect(await app.db.ledgerEntry.count({ where: { cause: 'fill' } })).toBe(1)
  })

  it('refuses a reused requestId with a different body', async () => {
    const { teams, stocks } = await setupRoom(app)
    const requestId = randomUUID()
    await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload: order(stocks.THIN!, 'buy', 100, { requestId }) })
    const conflict = await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload: order(stocks.THIN!, 'buy', 200, { requestId }) })
    expect(conflict.statusCode).toBe(409)
    expect(conflict.json().error.code).toBe('idempotency_conflict')
  })

  it('never lets simultaneous orders overspend one team’s cash', async () => {
    const { teams, stocks } = await setupRoom(app, { rules: { maxPositionFraction: 1, maxGrossExposure: 1 } })
    // Each order costs ~₹6 lakh; only one can fit in ₹10 lakh.
    const results = await Promise.all([
      app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload: order(stocks.DEEP!, 'buy', 6000) }),
      app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload: order(stocks.DEEP!, 'buy', 6000) }),
    ])
    const statuses = results.map((r) => r.json().data.order.status).sort()
    expect(statuses).toEqual(['filled', 'rejected'])
    expect((await portfolio(teams[0]!)).cashPaise).toBeGreaterThanOrEqual(0)
  })

  it('reconciles short then cover: borrow is released and only costs are lost', async () => {
    const { teams, stocks } = await setupRoom(app)
    await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload: order(stocks.DEEP!, 'short', 1000) })
    const shorted = await portfolio(teams[0]!)
    expect(shorted.positions[0].quantity).toBe(-1000)
    expect(shorted.restrictedCashPaise).toBeGreaterThan(0)

    await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload: order(stocks.DEEP!, 'cover', 1000) })
    const flat = await portfolio(teams[0]!)
    expect(flat.positions).toEqual([])
    expect(flat.cashPaise).toBeLessThan(STARTING_PAISE)
    expect(flat.cashPaise).toBeGreaterThan(STARTING_PAISE - 50_000) // ~₹300 of spread+fee
    const stock = await app.db.stock.findFirstOrThrow({ where: { ticker: 'DEEP' } })
    expect(stock.borrowUsed).toBe(0)
  })

  it('persists a rule rejection with its reason', async () => {
    const { teams, stocks } = await setupRoom(app)
    const response = await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload: order(stocks.THIN!, 'sell', 5) })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.order).toMatchObject({ status: 'rejected', rejectReason: 'wrong_intent' })
    expect(await app.db.ledgerEntry.count({ where: { cause: 'fill' } })).toBe(0)
  })

  it('refuses orders while the room is not open for trading', async () => {
    const { teams, stocks } = await setupRoom(app, { status: 'draft' })
    const response = await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload: order(stocks.THIN!, 'buy', 1) })
    expect(response.statusCode).toBe(409)
    expect(response.json().error.code).toBe('market_closed')
  })

  it('limits each team to one accepted order per interval', async () => {
    const { teams, stocks } = await setupRoom(app, { rules: { minOrderIntervalMs: 60_000 } })
    await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload: order(stocks.THIN!, 'buy', 1) })
    const second = await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload: order(stocks.THIN!, 'buy', 1) })
    expect(second.statusCode).toBe(429)
  })

  it('previews an order without persisting anything', async () => {
    const { teams, stocks } = await setupRoom(app)
    const { requestId: _, ...ticket } = order(stocks.THIN!, 'buy', 1000)
    const response = await app.inject({ method: 'POST', url: '/api/orders/preview', cookies: teams[0]!, payload: ticket })
    expect(response.json().data).toMatchObject({ ok: true, cashDeltaPaise: -10_065_243 })
    expect(await app.db.order.count()).toBe(0)
  })

  it('lists the team’s own order history newest first', async () => {
    const { teams, stocks } = await setupRoom(app, { teams: 2 })
    await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload: order(stocks.THIN!, 'buy', 1) })
    await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[1]!, payload: order(stocks.THIN!, 'buy', 2) })
    const mine = (await app.inject({ method: 'GET', url: '/api/orders', cookies: teams[0]! })).json().data
    expect(mine).toHaveLength(1)
    expect(mine[0].quantity).toBe(1)
  })
})

describe('order gates, in the order they run', () => {
  const place = (team: Record<string, string>, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/orders', cookies: team, payload })
  const preview = (team: Record<string, string>, { requestId: _, ...ticket }: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/orders/preview', cookies: team, payload: ticket })
  const refusal = (response: LightMyRequestResponse) => ({ status: response.statusCode, ...response.json().error })
  const SLOW = { rules: { minOrderIntervalMs: 60_000 } }

  it('replays a stored order, or refuses a changed body, before any other check', async () => {
    const { host, roomId, teams, stocks } = await setupRoom(app, SLOW)
    const payload = order(stocks.THIN!, 'buy', 100)
    const first = await place(teams[0]!, payload)
    await roundAction(app, host, roomId, 'pause')

    const retry = await place(teams[0]!, payload)
    expect(retry.statusCode).toBe(200)
    expect(retry.json().data).toEqual({ replayed: true, order: first.json().data.order })
    expect(refusal(await place(teams[0]!, { ...payload, quantity: 200 }))).toEqual({
      status: 409,
      code: 'idempotency_conflict',
      message: 'This request id was already used for a different order.',
    })
  })

  it('names why the market is closed: the room first, then the round', async () => {
    const draft = await setupRoom(app, { status: 'draft' })
    expect(refusal(await place(draft.teams[0]!, order(draft.stocks.THIN!, 'buy', 1)))).toEqual({
      status: 409,
      code: 'market_closed',
      message: 'Trading is not open right now.',
    })
    const noRound = await setupRoom(app, { code: 'TEST02', round: false })
    expect(refusal(await place(noRound.teams[0]!, order(noRound.stocks.THIN!, 'buy', 1)))).toEqual({
      status: 409,
      code: 'market_closed',
      message: 'Trading opens when the host starts the round.',
    })
  })

  it('refuses a frozen team once the market is open, for orders and estimates', async () => {
    const { host, roomId, teams, stocks } = await setupRoom(app)
    await app.db.team.updateMany({ where: { roomId: BigInt(roomId) }, data: { status: 'frozen' } })
    const frozen = { status: 403, code: 'team_inactive', message: "Your team can't trade right now. Ask the host." }
    expect(refusal(await place(teams[0]!, order(stocks.THIN!, 'buy', 1)))).toEqual(frozen)
    expect(refusal(await preview(teams[0]!, order(stocks.THIN!, 'buy', 1)))).toEqual(frozen)

    await roundAction(app, host, roomId, 'pause')
    expect(refusal(await place(teams[0]!, order(stocks.THIN!, 'buy', 1)))).toMatchObject({ code: 'market_closed' })
  })

  it('tells a team disqualified after its session was checked that it is disqualified', async () => {
    const { roomId, stocks } = await setupRoom(app)
    const team = await app.db.team.findFirstOrThrow({ where: { roomId: BigInt(roomId) } })
    await app.db.team.update({ where: { id: team.id }, data: { status: 'disqualified' } })
    const ref = { roomId: BigInt(roomId), teamId: team.id }
    await expect(placeOrder(app.db, ref, order(stocks.THIN!, 'buy', 1) as PlaceOrder)).rejects.toMatchObject({
      statusCode: 403,
      code: 'team_inactive',
      message: 'Your team has been disqualified.',
    })
  })

  it('404s a stock from another room before rate limiting', async () => {
    const { teams, stocks } = await setupRoom(app, SLOW)
    const other = await setupRoom(app, { code: 'TEST02' })
    await place(teams[0]!, order(stocks.DEEP!, 'buy', 1))
    const missing = { status: 404, code: 'not_found', message: 'Stock not found' }
    expect(refusal(await place(teams[0]!, order(other.stocks.THIN!, 'buy', 1)))).toEqual(missing)
    expect(refusal(await preview(teams[0]!, order(other.stocks.THIN!, 'buy', 1)))).toEqual(missing)
  })

  it('pauses a stock after news before rate limiting, and still estimates it', async () => {
    const { host, roomId, teams, stocks } = await setupRoom(app, SLOW)
    await place(teams[0]!, order(stocks.DEEP!, 'buy', 1))
    const news = { headline: 'Shock', kind: 'mechanical', impacts: { [stocks.THIN!]: 0.05 }, mode: 'publish' }
    await app.inject({ method: 'POST', url: `/api/host/rooms/${roomId}/news`, cookies: host, payload: news })

    expect(refusal(await place(teams[0]!, order(stocks.THIN!, 'buy', 1)))).toEqual({
      status: 409,
      code: 'news_pause',
      message: 'THIN reopens in a moment after the news — try again shortly.',
    })
    expect(refusal(await place(teams[0]!, order(stocks.DEEP!, 'buy', 1)))).toMatchObject({ status: 429, code: 'rate_limited' })
    expect((await preview(teams[0]!, order(stocks.THIN!, 'buy', 1))).json().data).toMatchObject({ ok: true })
  })

  it('counts a persisted rejection toward the interval, per team, before judging the next order', async () => {
    const { teams, stocks } = await setupRoom(app, { ...SLOW, teams: 2 })
    expect((await place(teams[0]!, order(stocks.THIN!, 'sell', 5))).json().data.order.status).toBe('rejected')
    expect(refusal(await place(teams[0]!, order(stocks.THIN!, 'buy', 1)))).toMatchObject({ status: 429, code: 'rate_limited' })
    expect(refusal(await place(teams[0]!, order(stocks.THIN!, 'sell', 5)))).toMatchObject({ status: 429, code: 'rate_limited' })
    expect(await app.db.order.count()).toBe(1)
    expect((await place(teams[1]!, order(stocks.THIN!, 'buy', 1))).json().data.order.status).toBe('filled')
  })
})

describe('order inputs', () => {
  it('reads the same rows, to the last bit, as the Prisma models', async () => {
    // A depth of 3 lakh makes pressure a repeating fraction, so a lossy float would show.
    const { host, roomId, teams, stocks } = await setupRoom(app, { stocks: [{ ...THIN_STOCK, depth: 300_000 }, DEEP_STOCK] })
    const filled = order(stocks.THIN!, 'buy', 1234, { limitPrice: 150 })
    await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload: filled })
    await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload: order(stocks.DEEP!, 'short', 777) })
    const rejected = order(stocks.DEEP!, 'sell', 5)
    await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload: rejected })
    const news = { headline: 'Shock', kind: 'mechanical', impacts: { [stocks.THIN!]: 0.0371 }, mode: 'publish' }
    await app.inject({ method: 'POST', url: `/api/host/rooms/${roomId}/news`, cookies: host, payload: news })

    const id = BigInt(roomId)
    const team = await app.db.team.findFirstOrThrow({ where: { roomId: id } })
    const ref = { roomId: id, teamId: team.id }
    const room = await app.db.room.findUniqueOrThrow({ where: { id } })
    const byId = <T extends { id: bigint }>(rows: readonly T[]) => [...rows].sort((a, b) => Number(a.id - b.id))
    const byStock = <T extends { stockId: bigint }>(rows: readonly T[]) => [...rows].sort((a, b) => Number(a.stockId - b.stockId))
    const prior = (requestId: unknown) =>
      app.db.order.findUniqueOrThrow({
        where: { teamId_requestId: { teamId: team.id, requestId: requestId as string } },
        include: { stock: { select: { ticker: true } } },
      })
    const expected = {
      room: { status: room.status, rules: room.rules },
      roundRunning: true,
      team: { status: team.status, cashPaise: team.cashPaise },
      stocks: byId(await app.db.stock.findMany({ where: { roomId: id } })),
      positions: byStock(await app.db.position.findMany({ where: { teamId: team.id } })),
      lastAcceptedAt: (await app.db.order.findFirstOrThrow({ where: { teamId: team.id }, orderBy: { acceptedAt: 'desc' } })).acceptedAt,
    }
    expect(expected.stocks.some((s) => s.reopensAt !== null && s.pressure !== 0)).toBe(true)

    for (const requestId of [filled.requestId, rejected.requestId]) {
      const inputs = await loadOrderInputs(app.db, ref, requestId as string)
      expect({ ...inputs, stocks: byId(inputs.stocks), positions: byStock(inputs.positions) }).toStrictEqual({ ...expected, prior: await prior(requestId) })
    }
    expect((await loadOrderInputs(app.db, ref)).prior).toBeNull()
    expect((await loadOrderInputs(app.db, ref, randomUUID())).prior).toBeNull()
  })
})

describe('host setup races', () => {
  it('returns 409, not 500, when two stocks with one ticker are created at once', async () => {
    const { host, roomId } = await setupRoom(app, { status: 'draft' })
    const payload = { ticker: 'TWIN', name: 'Twin', sector: 'X', openingPrice: 10, depth: 1000, borrowPool: 10 }
    const results = await Promise.all([
      app.inject({ method: 'POST', url: `/api/host/rooms/${roomId}/stocks`, cookies: host, payload }),
      app.inject({ method: 'POST', url: `/api/host/rooms/${roomId}/stocks`, cookies: host, payload }),
    ])
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409])
  })

  it('refuses team imports once the room is live', async () => {
    const { host, roomId } = await setupRoom(app)
    await app.inject({ method: 'POST', url: `/api/host/rooms/${roomId}/status`, cookies: host, payload: { status: 'live' } })
    const response = await app.inject({
      method: 'POST',
      url: `/api/host/rooms/${roomId}/teams`,
      cookies: host,
      payload: { teams: [{ name: 'Late', loginName: 'late', password: 'password-late' }] },
    })
    expect(response.statusCode).toBe(409)
  })
})

describe('practice reset', () => {
  it('restores every team’s cash, clears positions and reopens prices', async () => {
    const { teams, stocks, host, roomId } = await setupRoom(app)
    await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload: order(stocks.THIN!, 'buy', 1000) })
    const reset = await app.inject({ method: 'POST', url: `/api/host/rooms/${roomId}/reset-practice`, cookies: host })
    expect(reset.statusCode).toBe(200)

    const book = await portfolio(teams[0]!)
    expect(book.cashPaise).toBe(STARTING_PAISE)
    expect(book.positions).toEqual([])
    const market = (await app.inject({ method: 'GET', url: '/api/market', cookies: teams[0]! })).json().data
    expect(market.stocks.every((s: { mid: number }) => s.mid === 100)).toBe(true)
    expect(await app.db.ledgerEntry.count({ where: { cause: 'practice_reset' } })).toBe(1)
  })

  it('wipes practice trading automatically when the room goes live', async () => {
    const { teams, stocks, host, roomId } = await setupRoom(app)
    await app.inject({ method: 'POST', url: '/api/orders', cookies: teams[0]!, payload: order(stocks.THIN!, 'buy', 1000) })
    await app.inject({ method: 'POST', url: `/api/host/rooms/${roomId}/status`, cookies: host, payload: { status: 'live' } })
    const book = await portfolio(teams[0]!)
    expect(book.cashPaise).toBe(STARTING_PAISE)
    expect(book.positions).toEqual([])
  })

  it('is refused once the room has gone live', async () => {
    const { host, roomId } = await setupRoom(app)
    await app.inject({ method: 'POST', url: `/api/host/rooms/${roomId}/status`, cookies: host, payload: { status: 'live' } })
    const reset = await app.inject({ method: 'POST', url: `/api/host/rooms/${roomId}/reset-practice`, cookies: host })
    expect(reset.statusCode).toBe(409)
  })
})

describe('the room writer under contention', () => {
  const post = (team: Record<string, string>, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/orders', cookies: team, payload })

  it('executes one requestId once when ten copies arrive together', async () => {
    const { teams, stocks } = await setupRoom(app)
    const payload = order(stocks.THIN!, 'buy', 100)
    const responses = await Promise.all(Array.from({ length: 10 }, () => post(teams[0]!, payload)))

    expect(responses.map((r) => r.statusCode)).toEqual(Array(10).fill(200))
    const results = responses.map((r) => r.json().data)
    expect(results.filter((r) => r.replayed)).toHaveLength(9)
    expect(new Set(results.map((r) => JSON.stringify(r.order))).size).toBe(1)
    expect(results[0].order.status).toBe('filled')
    expect(await app.db.order.count()).toBe(1)
    expect(await app.db.ledgerEntry.count({ where: { cause: 'fill' } })).toBe(1)
  })

  it('keeps cash, positions, sequences and the ledger consistent when ten teams race ten orders each', async () => {
    const { roomId, teams, stocks } = await setupRoom(app, { teams: 10 })
    // Whether a sell, cover or buy fills depends on arrival order; the 5000-share buy always breaks a limit.
    const book: [string, 'buy' | 'sell' | 'short' | 'cover', number][] = [
      ['THIN', 'buy', 200],
      ['THIN', 'buy', 300],
      ['THIN', 'sell', 150],
      ['THIN', 'sell', 100],
      ['THIN', 'buy', 5000],
      ['DEEP', 'short', 300],
      ['DEEP', 'short', 200],
      ['DEEP', 'cover', 100],
      ['DEEP', 'cover', 250],
      ['DEEP', 'buy', 100],
    ]
    const responses = await Promise.all(
      teams.flatMap((team, i) => book.map(([ticker, intent, qty]) => post(team, order(stocks[ticker]!, intent, qty + i * 10)))),
    )

    expect(responses.map((r) => r.statusCode)).toEqual(Array(100).fill(200))
    expect(responses.every((r) => r.json().data.replayed === false)).toBe(true)
    const { filled, rejected } = await expectConsistentBooks(roomId)
    expect(filled + rejected).toBe(100)
    // Trades move pressure linearly and nothing decays it here (no ticker), so a lost update would show.
    for (const stock of await app.db.stock.findMany({ where: { roomId: BigInt(roomId) } })) {
      const fills = await app.db.order.aggregate({ where: { stockId: stock.id, status: 'filled' }, _sum: { quantity: true } })
      expect(stock.pressure).toBeCloseTo((stock.sensitivity * (fills._sum.quantity ?? 0)) / stock.depth, 12)
    }
    expect(filled).toBeGreaterThan(0)
    expect(rejected).toBeGreaterThanOrEqual(10)
  })
})

describe('maintenance liquidation postings', () => {
  it('posts each forced close to the ledger, position, borrow and price history', async () => {
    const loose = { maxPositionFraction: 1, maxShortFraction: 1, maxGrossExposure: 3, collateralRatio: 1 }
    const { roomId, teams, stocks } = await setupRoom(app, { teams: 2, rules: loose, stocks: [DEEP_STOCK, { ...DEEP_STOCK, ticker: 'DEEP2' }] })
    const place = (team: Record<string, string>, stockId: string, intent: 'buy' | 'short', qty: number) =>
      app.inject({ method: 'POST', url: '/api/orders', cookies: team, payload: order(stockId, intent, qty) })
    // Team 1 is leveraged past maintenance; team 2 holds a small, healthy long that must survive the tick.
    expect((await place(teams[0]!, stocks.DEEP!, 'buy', 7000)).json().data.order.status).toBe('filled')
    expect((await place(teams[0]!, stocks.DEEP2!, 'short', 7000)).json().data.order.status).toBe('filled')
    expect((await place(teams[1]!, stocks.DEEP!, 'buy', 500)).json().data.order.status).toBe('filled')

    const round = await app.db.round.findFirstOrThrow({ where: { roomId: BigInt(roomId), status: 'running' } })
    await tickRoom(app.db, BigInt(roomId), new Date((round.lastTickAt?.getTime() ?? Date.now()) + 1000))

    const forced = await app.db.order.findMany({ where: { requestHash: 'liquidation' }, orderBy: { acceptSeq: 'asc' } })
    expect(forced.map((o) => [o.intent, o.quantity]).sort()).toEqual([
      ['cover', 7000],
      ['sell', -7000],
    ])
    expect(await app.db.ledgerEntry.count({ where: { cause: 'liquidation' } })).toBe(2)
    expect((await portfolio(teams[0]!)).positions).toEqual([])
    expect((await portfolio(teams[1]!)).positions).toMatchObject([{ ticker: 'DEEP', quantity: 500 }])
    const { filled, rejected } = await expectConsistentBooks(roomId)
    expect([filled, rejected]).toEqual([5, 0])
  })
})
