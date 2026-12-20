import { neon } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-http'
import * as schema from './db/schema.js'
import type { Db } from './db/service.js'
import { settleQueuedLeveragedRedeems } from './leveraged/settle-queued.js'
import { syncUserHistoric } from './member-stats.js'
import { syncPrices } from './price-sync.js'
import { runStrategyPass } from './strategy-delegate.js'
import { syncTokenPrices } from './token-price-sync.js'
import { reconcileTontineDonations } from './tontine-reconcile.js'
import { processQueuedRedeems } from './wrapped-reconcile.js'

// ---------------------------------------------------------------------------
// Lazy keeper: the dashboard model applied to the wallet — housekeeping runs
// when members are actually active, not on a fixed cadence that keeps the
// Neon compute awake 24/7 (the 5-min cron schedule exhausted the free-tier
// quota on 2026-12-17). The hourly cron-job.org tick is the floor; member
// activity is what triggers extra passes.
//
// Serverless shape: the caller (api/[...path].ts) awaits this AFTER the
// response has been written — the client never pays the latency, and the
// invocation stays alive because the handler promise is still pending. Every
// task is best-effort and idempotent, so a killed invocation just resumes on
// the next pass (the strategy lease self-heals on its TTL).
// ---------------------------------------------------------------------------

/** Minimum spacing between two lazy passes on one instance. Cross-instance
 *  overlap is bounded by the keeper lease inside runStrategyPass and by the
 *  internal throttles of the sync tasks — worst case is a duplicate cheap scan. */
export const LAZY_KEEPER_INTERVAL_MS = 10 * 60 * 1000

/** Paths that never count as member activity: automated keeper/monitor
 *  traffic (cron-job.org, Helius) must not trigger the very passes it schedules. */
const EXCLUDED_PREFIXES = ['/fims/strategy/', '/fims/custodial/', '/fims/chain/webhook'] as const

// Automated leveraged endpoints (cron-job.org traffic) must not trigger the
// housekeeping they would themselves schedule — but /fims/leveraged/redeem
// IS a member operation and must keep counting as activity.
const EXCLUDED_EXACT = new Set(['/fims/leveraged/keeper-run', '/fims/leveraged/status'])

/** A request counts as member activity when it succeeded — auth probes and
 *  bot noise (401/404/429) never trigger a pass. */
export function isMemberActivity(method: string, pathname: string, status: number): boolean {
  if (method !== 'GET' && method !== 'POST') return false
  if (status < 200 || status >= 400) return false
  if (!pathname.startsWith('/fims/') && !pathname.startsWith('/media/')) return false
  if (EXCLUDED_EXACT.has(pathname)) return false
  return !EXCLUDED_PREFIXES.some((prefix) => pathname.startsWith(prefix))
}

/** The same tasks the hourly cron pass runs after share issuance, in the same
 *  order — kept separate from cron.ts so the money path there stays untouched.
 *  Each task is isolated: one failure never starves the rest. */
export async function runHousekeepingTasks(db: Db, log: (msg: string) => void = console.warn): Promise<string[]> {
  const failed: string[] = []
  const tasks: [string, () => Promise<unknown>][] = [
    ['redeems', () => processQueuedRedeems(db)],
    ['leveraged-redeems', () => settleQueuedLeveragedRedeems(db)],
    ['tontine', () => reconcileTontineDonations(db)],
    ['prices', () => syncPrices(db)],
    ['token-prices', () => syncTokenPrices(db)],
    ['user-historic', () => syncUserHistoric(db)],
  ]
  for (const [name, task] of tasks) {
    try {
      await task()
    } catch (error) {
      failed.push(name)
      log(`lazy keeper: ${name} failed — ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return failed
}

// Module-level throttle: one warm instance never runs more than one lazy
// pass per interval no matter how busy the session is.
let lastPassStartedAt = 0
let running: Promise<void> | null = null
let rerunAfterCurrent = false

export function resetLazyKeeperForTests(): void {
  lastPassStartedAt = 0
  running = null
  rerunAfterCurrent = false
}

/** Fire one housekeeping pass. Reads are throttled to one pass per interval —
 * browsing members must not spam chain scans — but OPERATIONS bypass the
 * throttle: after writing, a member needs the settled state on their very
 * next read, and once the Neon compute is awake the marginal queries are
 * free (the quota killer was the 24/7 fixed cadence, never activity-driven
 * work). An operation landing mid-pass queues exactly one rerun, so a burst
 * of operations settles everything without overlapping executions. */
export async function runLazyKeeperPass(
  db: Db,
  now = Date.now(),
  operation = false,
): Promise<'throttled' | 'running' | 'done'> {
  if (running) {
    if (!operation) return 'running'
    rerunAfterCurrent = true
    await running
    return 'done'
  }
  if (!operation && now - lastPassStartedAt < LAZY_KEEPER_INTERVAL_MS) return 'throttled'
  lastPassStartedAt = now
  running = (async () => {
    try {
      do {
        rerunAfterCurrent = false
        // runStrategyPass first like the cron pass: pre-program it is a cheap
        // skip, post-program it is the issuance/placement members wait on. Its
        // own errors must not starve housekeeping (and vice versa).
        await runStrategyPass(db).catch((error) =>
          console.warn(`lazy keeper: strategy pass failed — ${error instanceof Error ? error.message : String(error)}`),
        )
        await runHousekeepingTasks(db)
      } while (rerunAfterCurrent)
    } finally {
      running = null
    }
  })()
  await running
  return 'done'
}

/** Entry point for the serverless adapter: builds the drizzle handle from
 *  env like media.ts does (the adapter runs outside the Effect runtime). */
export async function maybeRunLazyKeeper(method: string, pathname: string, status: number): Promise<void> {
  if (!isMemberActivity(method, pathname, status)) return
  const url = process.env['DATABASE_URL']
  if (!url) return
  const db = drizzle(neon(url), { schema }) as Db
  await runLazyKeeperPass(db, Date.now(), method === 'POST').catch((error) =>
    console.warn(`lazy keeper: pass failed — ${error instanceof Error ? error.message : String(error)}`),
  )
}
