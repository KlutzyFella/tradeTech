import { PrismaPg } from '@prisma/adapter-pg'
import type { FastifyPluginAsync } from 'fastify'
import fp from 'fastify-plugin'
import { PrismaClient } from '../generated/prisma/client.ts'
import { countingPool } from '../rooms/lock-trace.ts'

declare module 'fastify' {
  interface FastifyInstance {
    db: PrismaClient
  }
}

interface DbPluginOptions {
  connectionString: string
  poolMax: number
  /** Count SQL statements per room-lock transaction (ROOM_LOCK_TRACE). */
  traceSql: boolean
}

/**
 * Decorates the app with a Prisma client.
 * Room mutations must run inside a transaction that first takes
 * pg_advisory_xact_lock on the room (single writer per room, see ADR 0002).
 */
const db: FastifyPluginAsync<DbPluginOptions> = async (app, opts) => {
  const poolConfig = { connectionString: opts.connectionString, max: opts.poolMax }
  const adapter = opts.traceSql ? new PrismaPg(countingPool(poolConfig), { disposeExternalPool: true }) : new PrismaPg(poolConfig)
  const prisma = new PrismaClient({ adapter })
  await prisma.$connect()
  app.decorate('db', prisma)
  app.addHook('onClose', async () => {
    await prisma.$disconnect()
  })
}

export const dbPlugin = fp(db, { name: 'db' })
