import type { Order, Position, PrismaClient, Room, Stock, Team } from '../generated/prisma/client.ts'
import type { Tx } from '../rooms/room-lock.ts'
import type { TeamRef } from './order-service.ts'

/** Everything an order or an estimate is judged against, as one statement read it. */
export interface OrderInputs {
  /** The team's earlier order with this request id, if one was asked for and exists. */
  readonly prior: (Order & { stock: { ticker: string } }) | null
  readonly room: Pick<Room, 'status' | 'rules'>
  readonly roundRunning: boolean
  readonly team: Pick<Team, 'status' | 'cashPaise'>
  readonly stocks: readonly Stock[]
  /** Every position row of the team, zero quantities included. */
  readonly positions: readonly Position[]
  /** When the team's latest order of any status was accepted. */
  readonly lastAcceptedAt: Date | null
}

/** A row as json_build_object writes it: bigints as text, so none passes through a JSON number, and dates as ISO strings. */
type Json<T> = {
  [K in keyof T]: T[K] extends bigint | Date ? string : T[K] extends bigint | Date | null ? string | null : T[K]
}

interface InputsRow {
  readonly roomStatus: Room['status']
  readonly rules: Room['rules']
  readonly roundRunning: boolean
  readonly teamStatus: Team['status']
  readonly cashPaise: bigint
  readonly stocks: Json<Stock>[]
  readonly positions: Json<Position>[]
  readonly prior: (Json<Order> & { ticker: string }) | null
  readonly lastAcceptedAt: Date | null
}

const dateOrNull = (iso: string | null): Date | null => (iso === null ? null : new Date(iso))

const stockFrom = (s: Json<Stock>): Stock => ({ ...s, id: BigInt(s.id), roomId: BigInt(s.roomId), reopensAt: dateOrNull(s.reopensAt) })

const positionFrom = (p: Json<Position>): Position => ({
  ...p,
  roomId: BigInt(p.roomId),
  teamId: BigInt(p.teamId),
  stockId: BigInt(p.stockId),
  costBasisPaise: BigInt(p.costBasisPaise),
  realizedPnlPaise: BigInt(p.realizedPnlPaise),
})

const orderFrom = ({ ticker, ...o }: Json<Order> & { ticker: string }): Order & { stock: { ticker: string } } => ({
  ...o,
  id: BigInt(o.id),
  roomId: BigInt(o.roomId),
  teamId: BigInt(o.teamId),
  stockId: BigInt(o.stockId),
  acceptSeq: BigInt(o.acceptSeq),
  costPaise: o.costPaise === null ? null : BigInt(o.costPaise),
  acceptedAt: new Date(o.acceptedAt),
  stock: { ticker },
})

/**
 * Reads the room, the team's book and, given `requestId`, the team's order
 * with that id, in one statement: one snapshot under READ COMMITTED. A
 * writer calls it after pg_advisory_xact_lock returns, so it sees every
 * order committed before it took the lock.
 */
export async function loadOrderInputs(db: PrismaClient | Tx, ref: TeamRef, requestId?: string): Promise<OrderInputs> {
  const [row] = await db.$queryRaw<InputsRow[]>`
    SELECT
      r.status::text AS "roomStatus",
      r.rules,
      EXISTS (SELECT 1 FROM rounds rd WHERE rd."roomId" = r.id AND rd.status = 'running') AS "roundRunning",
      t.status::text AS "teamStatus",
      t."cashPaise",
      (SELECT coalesce(json_agg(json_build_object(
          'id', s.id::text, 'roomId', s."roomId"::text, 'ticker', s.ticker, 'name', s.name, 'sector', s.sector,
          'profile', s.profile, 'openingPrice', s."openingPrice", 'anchor', s.anchor, 'pressure', s.pressure,
          'noise', s.noise, 'depth', s.depth, 'sensitivity', s.sensitivity, 'halfLifeMin', s."halfLifeMin",
          'shortable', s.shortable, 'borrowPool', s."borrowPool", 'borrowUsed', s."borrowUsed",
          'bandReference', s."bandReference", 'bandFraction', s."bandFraction", 'halted', s.halted,
          'haltReason', s."haltReason", 'reopensAt', s."reopensAt") ORDER BY s.id), '[]')
        FROM stocks s WHERE s."roomId" = r.id) AS stocks,
      (SELECT coalesce(json_agg(json_build_object(
          'roomId', p."roomId"::text, 'teamId', p."teamId"::text, 'stockId', p."stockId"::text, 'quantity', p.quantity,
          'costBasisPaise', p."costBasisPaise"::text, 'realizedPnlPaise', p."realizedPnlPaise"::text) ORDER BY p."stockId"), '[]')
        FROM positions p WHERE p."teamId" = t.id) AS positions,
      (SELECT json_build_object(
          'id', o.id::text, 'roomId', o."roomId"::text, 'teamId', o."teamId"::text, 'stockId', o."stockId"::text,
          'requestId', o."requestId", 'requestHash', o."requestHash", 'acceptSeq', o."acceptSeq"::text,
          'intent', o.intent, 'quantity', o.quantity, 'limitPrice', o."limitPrice", 'status', o.status,
          'avgPrice', o."avgPrice", 'costPaise', o."costPaise"::text, 'rejectReason', o."rejectReason",
          'rejectMessage', o."rejectMessage", 'acceptedAt', o."acceptedAt", 'ticker', os.ticker)
        FROM orders o JOIN stocks os ON os.id = o."stockId"
        WHERE o."teamId" = t.id AND o."requestId" = ${requestId ?? null}::uuid) AS prior,
      (SELECT max(o."acceptedAt") FROM orders o WHERE o."teamId" = t.id) AS "lastAcceptedAt"
    FROM rooms r JOIN teams t ON t."roomId" = r.id
    WHERE r.id = ${ref.roomId} AND t.id = ${ref.teamId}`
  if (!row) throw new Error(`team ${ref.teamId} of room ${ref.roomId} not found`)
  return {
    prior: row.prior && orderFrom(row.prior),
    room: { status: row.roomStatus, rules: row.rules },
    roundRunning: row.roundRunning,
    team: { status: row.teamStatus, cashPaise: row.cashPaise },
    stocks: row.stocks.map(stockFrom),
    positions: row.positions.map(positionFrom),
    lastAcceptedAt: row.lastAcceptedAt,
  }
}
