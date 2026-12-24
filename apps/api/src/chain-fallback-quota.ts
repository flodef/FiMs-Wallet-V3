import { DatabaseError } from './db/service.js'
import { isInfraDbError } from './degraded.js'

// Degraded-mode chain relay quota. While the Neon database is down the
// DB-backed rate limiter cannot charge anything and the relay would fail
// closed entirely — yet members still need balance reads for the wallet to
// work. This in-memory fixed-window limiter covers ONLY the two read-only
// methods the wallet needs (balance + token accounts), per instance. It is
// deliberately stricter than the DB buckets and never substitutes for them:
// the moment the database writes succeed again it plays no role.

const FALLBACK_WINDOW_MS = 10 * 60 * 1000
export const CHAIN_FALLBACK_PER_IP = 60
export const CHAIN_FALLBACK_GLOBAL = 600
const FALLBACK_IP_MAP_MAX = 5000

export const CHAIN_FALLBACK_METHODS = new Set(['getBalance', 'getTokenAccountsByOwner'])

// Handler-level decision: the fallback applies ONLY when the bucket write
// failed on an infrastructure database error (Neon quota, socket, timeout).
// Any other failure keeps the fail-closed behavior.
export const chainRpcFallbackDecision = (error: unknown): 'fallback' | 'unavailable' =>
  error instanceof DatabaseError && isInfraDbError(error.cause) ? 'fallback' : 'unavailable'

export const chainRpcFallbackAllowed = (calls: unknown[]): boolean =>
  calls.every(
    (call) =>
      typeof call === 'object' &&
      call !== null &&
      typeof (call as { method?: unknown }).method === 'string' &&
      CHAIN_FALLBACK_METHODS.has((call as { method: string }).method),
  )

interface WindowCounter {
  count: number
  windowStart: number
}

const ipCounters = new Map<string, WindowCounter>()
let globalCounter: WindowCounter = { count: 0, windowStart: 0 }

const purgeExpiredWindows = (windowStart: number) => {
  for (const [ip, entry] of ipCounters) {
    if (entry.windowStart !== windowStart) ipCounters.delete(ip)
  }
}

// Charges `calls.length` per allowed request. The check happens BEFORE any
// charge so a denied request never consumes the shared budget. Returns true
// when the batch is allowed.
export const consumeChainFallbackQuota = ({
  calls,
  ip,
  now = Date.now(),
}: {
  calls: unknown[]
  ip: string
  now?: number
}): boolean => {
  const windowStart = Math.floor(now / FALLBACK_WINDOW_MS) * FALLBACK_WINDOW_MS
  const cost = calls.length

  const ipEntry = ipCounters.get(ip)
  const ipCount = ipEntry && ipEntry.windowStart === windowStart ? ipEntry.count : 0
  const globalCount = globalCounter.windowStart === windowStart ? globalCounter.count : 0

  if (ipCount + cost > CHAIN_FALLBACK_PER_IP) return false
  if (globalCount + cost > CHAIN_FALLBACK_GLOBAL) return false

  const knownIp = ipEntry !== undefined && ipEntry.windowStart === windowStart
  if (!knownIp) {
    purgeExpiredWindows(windowStart)
    if (!ipCounters.has(ip) && ipCounters.size >= FALLBACK_IP_MAP_MAX) return false
  }

  ipCounters.set(ip, { count: ipCount + cost, windowStart })
  globalCounter = { count: globalCount + cost, windowStart }
  return true
}
