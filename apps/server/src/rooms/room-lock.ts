import type { Prisma, PrismaClient } from '../generated/prisma/client.ts'
import { markSpan, traceLock, type LockLabel } from './lock-trace.ts'

export type Tx = Prisma.TransactionClient

/**
 * Runs `fn` as the room's single writer (ADR 0002): one transaction holding
 * pg_advisory_xact_lock(roomId), so all mutations of a room — and of every
 * team in it — are serialized. The lock is released on commit/rollback.
 */
export async function withRoomLock<T>(db: PrismaClient, roomId: bigint, label: LockLabel, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return traceLock(label, (span) =>
    db.$transaction(
      async (tx) => {
        markSpan(span, 'callbackAt')
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${roomId})`
        markSpan(span, 'lockedAt')
        const result = await fn(tx)
        markSpan(span, 'fnDoneAt')
        return result
      },
      { maxWait: 5_000, timeout: 10_000 },
    ),
  )
}

declare const reserved: unique symbol

/** A room_events offset taken from the room row, with the market version its event carries. */
export interface EventSlot {
  readonly offset: bigint
  readonly marketVersion: bigint
  readonly [reserved]: true
}

const slotFrom = (room: { nextEventOffset: bigint; marketVersion: bigint }): EventSlot =>
  ({ offset: room.nextEventOffset - 1n, marketVersion: room.marketVersion }) as EventSlot

/** Takes the room's next order sequence number. Caller holds the room lock. */
export async function reserveOrderSeq(tx: Tx, roomId: bigint): Promise<bigint> {
  const room = await tx.room.update({ where: { id: roomId }, data: { nextOrderSeq: { increment: 1 } }, select: { nextOrderSeq: true } })
  return room.nextOrderSeq - 1n
}

/**
 * Takes a fill's order sequence number and the slot of its quote event, which
 * moves the market, in one update of the room row. Caller holds the room lock.
 */
export async function reserveFillCounters(tx: Tx, roomId: bigint): Promise<{ acceptSeq: bigint; event: EventSlot }> {
  const room = await tx.room.update({
    where: { id: roomId },
    data: { nextOrderSeq: { increment: 1 }, nextEventOffset: { increment: 1 }, marketVersion: { increment: 1 } },
    select: { nextOrderSeq: true, nextEventOffset: true, marketVersion: true },
  })
  return { acceptSeq: room.nextOrderSeq - 1n, event: slotFrom(room) }
}

/** Writes an event into the room's event log / outbox at a reserved slot. */
export async function insertRoomEvent(
  tx: Tx,
  roomId: bigint,
  slot: EventSlot,
  event: { type: string; payload: Prisma.InputJsonValue; isPublic: boolean },
): Promise<void> {
  await tx.roomEvent.create({
    data: { roomId, offset: slot.offset, marketVersion: slot.marketVersion, type: event.type, payload: event.payload, isPublic: event.isPublic },
  })
}

/**
 * Appends to the room's event log / outbox inside the writer transaction and
 * bumps the market version when the market changed.
 */
export async function appendRoomEvent(
  tx: Tx,
  roomId: bigint,
  event: { type: string; payload: Prisma.InputJsonValue; isPublic: boolean; marketChanged: boolean },
): Promise<void> {
  const room = await tx.room.update({
    where: { id: roomId },
    data: {
      nextEventOffset: { increment: 1 },
      ...(event.marketChanged ? { marketVersion: { increment: 1 } } : {}),
    },
    select: { nextEventOffset: true, marketVersion: true },
  })
  await insertRoomEvent(tx, roomId, slotFrom(room), event)
}
