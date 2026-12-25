import { PrismaClient } from '@prisma/client'

declare global {
  // eslint-disable-next-line no-var
  var __prisma: PrismaClient | undefined
}

function createPrismaClient() {
  return new PrismaClient({
    log: process.env.NODE_ENV === 'development' ? ['error'] : ['error'],
  })
}

// Always cache the PrismaClient singleton on globalThis in both development and production
// so Next.js route bundles inside the same Node process share one connection pool.
export const prisma = globalThis.__prisma ?? createPrismaClient()

globalThis.__prisma = prisma