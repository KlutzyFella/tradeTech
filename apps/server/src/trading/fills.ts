import { randomUUID } from 'node:crypto'
import type { OrderIntent } from '@tradetech/contracts'
import { applyFillToPosition, pressureAfter } from '@tradetech/engine'
import type { Order, Position, Stock } from '../generated/prisma/client.ts'
import { recordPricesOf } from '../market/price-history.ts'
import { insertRoomEvent, reserveFillCounters, type EventSlot, type Tx } from '../rooms/room-lock.ts'

export interface FillEffects {
  readonly signedQuantity: number
  readonly cashDeltaPaise: bigint
  readonly midAfter: number
  readonly borrowDelta: number
}

/** Who fills what, as read under the room lock that is still held. */
export interface FillTarget {
  readonly roomId: bigint
  readonly teamId: bigint
  readonly stock: Stock
  /** The team's current position row in `stock`, or null if it never held it. */
  readonly position: Position | null
}

/**
 * Applies a fill's effects atomically: dealer pressure and borrow on the
 * stock, team cash, the position's basis and realized P&L, a ledger posting
 * and a public quote event at `event`. Caller holds the room lock.
 */
export async function applyFillEffects(
  tx: Tx,
  target: FillTarget,
  event: EventSlot,
  fill: FillEffects,
  orderId: bigint,
  cause: 'fill' | 'liquidation',
): Promise<Stock> {
  const { roomId, teamId, stock } = target
  const updated = await tx.stock.update({
    where: { id: stock.id },
    data: {
      pressure: pressureAfter(stock.pressure, stock, fill.signedQuantity),
      borrowUsed: { increment: fill.borrowDelta },
    },
  })
  await tx.team.update({ where: { id: teamId }, data: { cashPaise: { increment: fill.cashDeltaPaise } } })
  // The chart shows the move the moment it happens, not at the next sample.
  await recordPricesOf(tx, [updated], new Date())

  const next = applyFillToPosition(
    target.position ?? { quantity: 0, costBasisPaise: 0n, realizedPnlPaise: 0n },
    fill.signedQuantity,
    fill.cashDeltaPaise,
  )
  await tx.position.upsert({
    where: { teamId_stockId: { teamId, stockId: stock.id } },
    create: { roomId, teamId, stockId: stock.id, ...next },
    update: next,
  })
  await insertRoomEvent(tx, roomId, event, { type: 'quote', payload: { stockId: stock.id.toString(), mid: fill.midAfter }, isPublic: true })
  await tx.ledgerEntry.create({
    data: { roomId, teamId, amountPaise: fill.cashDeltaPaise, cause, orderId, eventOffset: event.offset },
  })
  return updated
}

/** Records a server-initiated (liquidation) order that closes `target.position`, and applies its fill. */
export async function recordForcedFill(
  tx: Tx,
  target: FillTarget & { readonly position: Position },
  fill: FillEffects & { averagePrice: number },
): Promise<{ order: Order; stock: Stock }> {
  const intent: OrderIntent = fill.signedQuantity > 0 ? 'cover' : 'sell'
  const { acceptSeq, event } = await reserveFillCounters(tx, target.roomId)
  const order = await tx.order.create({
    data: {
      roomId: target.roomId,
      teamId: target.teamId,
      stockId: target.stock.id,
      requestId: randomUUID(),
      requestHash: 'liquidation',
      acceptSeq,
      intent,
      quantity: fill.signedQuantity,
      status: 'filled',
      avgPrice: fill.averagePrice,
      costPaise: -fill.cashDeltaPaise,
    },
  })
  return { order, stock: await applyFillEffects(tx, target, event, fill, order.id, 'liquidation') }
}
