import { createHash } from 'node:crypto'
import type { OrderPreview, OrderTicketInput, PlaceOrder, PlaceOrderResult } from '@tradetech/contracts'
import { evaluateOrder, type OrderDecision } from '@tradetech/engine'
import type { Position, PrismaClient, Room, Stock, Team } from '../generated/prisma/client.ts'
import { AppError, notFound } from '../http/errors.ts'
import { tagLockSpan } from '../rooms/lock-trace.ts'
import { reserveFillCounters, reserveOrderSeq, withRoomLock, type Tx } from '../rooms/room-lock.ts'
import { parseRoomRules } from '../rooms/rules.ts'
import { applyFillEffects } from './fills.ts'
import { quotesFor, stockTradingState } from './market-state.ts'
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

interface TradingSnapshot {
  readonly room: Room
  readonly team: Team
  readonly stock: Stock
  readonly position: Position | null
  readonly decision: OrderDecision
}

/**
 * Loads the team's book and evaluates the ticket. Must run inside the room
 * lock to be authoritative. A preview skips the "round running" and news
 * pause gates: it only estimates, and the client shows why trading is shut.
 */
async function evaluate(tx: Tx, ref: TeamRef, ticket: OrderTicketInput, mode: 'place' | 'preview' = 'place'): Promise<TradingSnapshot> {
  const room = await tx.room.findUniqueOrThrow({ where: { id: ref.roomId } })
  if (!(mode === 'place' ? TRADING_STATUSES : PREVIEW_STATUSES).has(room.status)) {
    throw new AppError(409, 'market_closed', 'Trading is not open right now.')
  }
  if (mode === 'place') {
    const running = await tx.round.findFirst({ where: { roomId: ref.roomId, status: 'running' }, select: { id: true } })
    if (!running) throw new AppError(409, 'market_closed', 'Trading opens when the host starts the round.')
  }
  const team = await tx.team.findUniqueOrThrow({ where: { id: ref.teamId } })
  if (team.status !== 'active') {
    const message = team.status === 'disqualified' ? 'Your team has been disqualified.' : "Your team can't trade right now. Ask the host."
    throw new AppError(403, 'team_inactive', message)
  }

  const stocks = await tx.stock.findMany({ where: { roomId: ref.roomId } })
  const stock = stocks.find((s) => s.id.toString() === ticket.stockId)
  if (!stock) throw notFound('Stock')
  if (mode === 'place' && stock.reopensAt && stock.reopensAt.getTime() > Date.now()) {
    throw new AppError(409, 'news_pause', `${stock.ticker} reopens in a moment after the news — try again shortly.`)
  }
  const positions = await tx.position.findMany({ where: { teamId: ref.teamId } })
  const rules = parseRoomRules(room.rules)

  const decision = evaluateOrder(
    {
      cash: Number(team.cashPaise) / 100,
      positions: new Map(positions.map((p) => [p.stockId.toString(), p.quantity])),
      quotes: quotesFor(stocks, rules),
      stock: stockTradingState(stock),
      rules,
    },
    { stockId: ticket.stockId, intent: ticket.intent, quantity: ticket.quantity, limitPrice: ticket.limitPrice },
  )
  return { room, team, stock, position: positions.find((p) => p.stockId === stock.id) ?? null, decision }
}

async function enforceRateLimit(tx: Tx, ref: TeamRef, minIntervalMs: number): Promise<void> {
  if (minIntervalMs <= 0) return
  const last = await tx.order.findFirst({
    where: { teamId: ref.teamId },
    orderBy: { acceptedAt: 'desc' },
    select: { acceptedAt: true },
  })
  if (last && Date.now() - last.acceptedAt.getTime() < minIntervalMs) {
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
    const prior = await tx.order.findUnique({
      where: { teamId_requestId: { teamId: ref.teamId, requestId: input.requestId } },
      include: { stock: { select: { ticker: true } } },
    })
    if (prior) {
      if (prior.requestHash !== hash) {
        throw new AppError(409, 'idempotency_conflict', 'This request id was already used for a different order.')
      }
      tagLockSpan('replayed')
      return { order: toOrderView(prior), replayed: true }
    }

    const snapshot = await evaluate(tx, ref, input)
    await enforceRateLimit(tx, ref, parseRoomRules(snapshot.room.rules).minOrderIntervalMs)
    const { decision, stock, position } = snapshot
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
  const { decision } = await db.$transaction((tx) => evaluate(tx, ref, ticket, 'preview'))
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
