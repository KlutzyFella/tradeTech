import { createHash } from 'node:crypto'
import type { OrderPreview, OrderTicketInput, PlaceOrder, PlaceOrderResult } from '@tradetech/contracts'
import { evaluateOrder, type OrderDecision } from '@tradetech/engine'
import type { Position, PrismaClient, Stock } from '../generated/prisma/client.ts'
import { AppError, notFound } from '../http/errors.ts'
import { tagLockSpan } from '../rooms/lock-trace.ts'
import { reserveFillCounters, reserveOrderSeq, withRoomLock } from '../rooms/room-lock.ts'
import { parseRoomRules } from '../rooms/rules.ts'
import { applyFillEffects } from './fills.ts'
import { quotesFor, stockTradingState } from './market-state.ts'
import { loadOrderInputs, type OrderInputs } from './order-inputs.ts'
import { toOrderView } from './views.ts'

const TRADING_STATUSES = new Set(['practice', 'live'])
/** Estimates are read-only, so they also work while paused and between rounds (prices are frozen then). */
const PREVIEW_STATUSES = new Set(['practice', 'live', 'paused'])

export interface TeamRef {
  readonly teamId: bigint
  readonly roomId: bigint
}

function requestHash(ticket: OrderTicketInput): string {
  const canonical = JSON.stringify([ticket.stockId, ticket.intent, ticket.quantity, ticket.limitPrice ?? null])
  return createHash('sha256').update(canonical).digest('hex')
}

interface Judgement {
  readonly stock: Stock
  readonly position: Position | null
  readonly decision: OrderDecision
}

/**
 * Applies the trading gates and evaluates the ticket. A preview
 * skips the "round running", news pause and order interval gates: it only
 * estimates, and the client shows why trading is shut.
 */
function judge(inputs: OrderInputs, ticket: OrderTicketInput, mode: 'place' | 'preview', now: number): Judgement {
  if (!(mode === 'place' ? TRADING_STATUSES : PREVIEW_STATUSES).has(inputs.room.status)) {
    throw new AppError(409, 'market_closed', 'Trading is not open right now.')
  }
  if (mode === 'place' && !inputs.roundRunning) throw new AppError(409, 'market_closed', 'Trading opens when the host starts the round.')
  if (inputs.team.status !== 'active') {
    const message = inputs.team.status === 'disqualified' ? 'Your team has been disqualified.' : "Your team can't trade right now. Ask the host."
    throw new AppError(403, 'team_inactive', message)
  }

  const stock = inputs.stocks.find((s) => s.id.toString() === ticket.stockId)
  if (!stock) throw notFound('Stock')
  if (mode === 'place' && stock.reopensAt && stock.reopensAt.getTime() > now) {
    throw new AppError(409, 'news_pause', `${stock.ticker} reopens in a moment after the news — try again shortly.`)
  }
  const rules = parseRoomRules(inputs.room.rules)

  const decision = evaluateOrder(
    {
      cash: Number(inputs.team.cashPaise) / 100,
      positions: new Map(inputs.positions.map((p) => [p.stockId.toString(), p.quantity])),
      quotes: quotesFor(inputs.stocks, rules),
      stock: stockTradingState(stock),
      rules,
    },
    { stockId: ticket.stockId, intent: ticket.intent, quantity: ticket.quantity, limitPrice: ticket.limitPrice },
  )
  if (mode === 'place') enforceRateLimit(inputs.lastAcceptedAt, rules.minOrderIntervalMs, now)
  return { stock, position: inputs.positions.find((p) => p.stockId === stock.id) ?? null, decision }
}

function enforceRateLimit(lastAcceptedAt: Date | null, minIntervalMs: number, now: number): void {
  if (minIntervalMs > 0 && lastAcceptedAt && now - lastAcceptedAt.getTime() < minIntervalMs) {
    const seconds = +(minIntervalMs / 1000).toFixed(1)
    const gap = seconds === 1 ? 'second' : `${seconds} seconds`
    throw new AppError(429, 'rate_limited', `One order every ${gap}. Try again in a moment.`)
  }
}

/**
 * Accepts one order atomically as the room's single writer. Idempotent on
 * (team, requestId): a retry returns the stored result; a reused id with a
 * different body is refused. Rule rejections are persisted with their reason.
 */
export async function placeOrder(db: PrismaClient, ref: TeamRef, input: PlaceOrder): Promise<PlaceOrderResult> {
  const hash = requestHash(input)
  return withRoomLock(db, ref.roomId, 'order', async (tx) => {
    const inputs = await loadOrderInputs(tx, ref, input.requestId)
    const { prior } = inputs
    if (prior) {
      if (prior.requestHash !== hash) {
        throw new AppError(409, 'idempotency_conflict', 'This request id was already used for a different order.')
      }
      tagLockSpan('replayed')
      return { order: toOrderView(prior), replayed: true }
    }

    const { decision, stock, position } = judge(inputs, input, 'place', Date.now())
    const sign = input.intent === 'buy' || input.intent === 'cover' ? 1 : -1
    const columns = {
      roomId: ref.roomId,
      teamId: ref.teamId,
      stockId: stock.id,
      requestId: input.requestId,
      requestHash: hash,
      intent: input.intent,
      quantity: sign * input.quantity,
      limitPrice: input.limitPrice ?? null,
    }

    if (!decision.ok) {
      const order = await tx.order.create({
        data: {
          ...columns,
          acceptSeq: await reserveOrderSeq(tx, ref.roomId),
          status: 'rejected',
          rejectReason: decision.reason,
          rejectMessage: decision.message,
        },
      })
      tagLockSpan(order.status)
      return { order: toOrderView({ ...order, stock }), replayed: false }
    }

    const { acceptSeq, event } = await reserveFillCounters(tx, ref.roomId)
    const order = await tx.order.create({
      data: { ...columns, acceptSeq, status: 'filled', avgPrice: decision.averagePrice, costPaise: -decision.cashDeltaPaise },
    })
    await applyFillEffects(tx, { ...ref, stock, position }, event, decision, order.id, 'fill')
    tagLockSpan(order.status)
    return { order: toOrderView({ ...order, stock }), replayed: false }
  })
}

/** Estimates an order against current state without persisting anything. */
export async function previewOrder(db: PrismaClient, ref: TeamRef, ticket: OrderTicketInput): Promise<OrderPreview> {
  const { decision } = judge(await loadOrderInputs(db, ref), ticket, 'preview', Date.now())
  if (!decision.ok) {
    return {
      ok: false,
      reason: decision.reason,
      message: decision.message,
      ...(decision.maxQuantity === undefined ? {} : { maxQuantity: decision.maxQuantity }),
    }
  }
  return {
    ok: true,
    averagePrice: decision.averagePrice,
    cashDeltaPaise: Number(decision.cashDeltaPaise),
    midAfter: decision.midAfter,
    marketPrice: decision.midBefore,
    fillPrice: decision.fillPrice,
    spreadCostPaise: Math.round(decision.spreadCost * 100),
    feeCostPaise: Math.round(decision.feeCost * 100),
  }
}
