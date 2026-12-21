import { randomUUID } from 'node:crypto'
import type { OrderIntent } from '@tradetech/contracts'
import { applyFillToPosition, pressureAfter } from '@tradetech/engine'
import type { Order, Position, Stock } from '../generated/prisma/client.ts'
import { recordPricesOf } from '../market/price-history.ts'
import { insertRoomEvent, reserveFillCounters, type Tx } from '../rooms/room-lock.ts'

interface FillEffects {
  readonly signedQuantity: number
  readonly cashDeltaPaise: bigint
  readonly averagePrice: number
  readonly midAfter: number
  readonly borrowDelta: number
}

/** Who fills what, as read under the room lock that is still held. */
interface FillTarget {
  readonly roomId: bigint
  readonly teamId: bigint
  readonly stock: Stock
  readonly position: Position | null
}

/** The order row's fields that the caller chooses. */
interface FillTicket {
  readonly requestId: string
  readonly requestHash: string
  readonly intent: OrderIntent
  readonly limitPrice?: number | null
}

/**
 * Records a filled order and applies its effects atomically: the order row,
 * dealer pressure and borrow on the stock, team cash, the position's basis and
 * realized P&L, a ledger posting and a public quote event. Caller holds the
 * room lock.
 */
export async function recordFill(
  tx: Tx,
  target: FillTarget,
  ticket: FillTicket,
  fill: FillEffects,
  cause: 'fill' | 'liquidation',
): Promise<{ order: Order; stock: Stock }> {
  const { roomId, teamId, stock } = target
  const { acceptSeq, event } = await reserveFillCounters(tx, roomId)
  const order = await tx.order.create({
    data: {
      roomId,
      teamId,
      stockId: stock.id,
      ...ticket,
      acceptSeq,
      quantity: fill.signedQuantity,
      status: 'filled',
      avgPrice: fill.averagePrice,
      costPaise: -fill.cashDeltaPaise,
    },
  })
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
    data: { roomId, teamId, amountPaise: fill.cashDeltaPaise, cause, orderId: order.id, eventOffset: event.offset },
  })
  return { order, stock: updated }
}

/** Records a server-initiated (liquidation) order that closes `target.position`, and applies its fill. */
export function recordForcedFill(
  tx: Tx,
  target: FillTarget & { readonly position: Position },
  fill: FillEffects,
): Promise<{ order: Order; stock: Stock }> {
  const intent: OrderIntent = fill.signedQuantity > 0 ? 'cover' : 'sell'
  return recordFill(tx, target, { requestId: randomUUID(), requestHash: 'liquidation', intent }, fill, 'liquidation')
}
