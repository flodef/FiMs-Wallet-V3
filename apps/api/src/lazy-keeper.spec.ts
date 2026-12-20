import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./member-stats.js', () => ({ syncUserHistoric: vi.fn(async () => ({ inserted: 0 })) }))
vi.mock('./price-sync.js', () => ({ syncPrices: vi.fn(async () => ({ inserted: 0 })) }))
vi.mock('./strategy-delegate.js', () => ({ runStrategyPass: vi.fn(async () => ({ deposits: [] })) }))
vi.mock('./token-price-sync.js', () => ({ syncTokenPrices: vi.fn(async () => ({ skipped: [], updated: 0 })) }))
vi.mock('./tontine-reconcile.js', () => ({
  reconcileTontineDonations: vi.fn(async () => ({ recorded: 0, scanned: 0 })),
}))
vi.mock('./wrapped-reconcile.js', () => ({ processQueuedRedeems: vi.fn(async () => ({ attempted: 0, settled: 0 })) }))
vi.mock('./leveraged/settle-queued.js', () => ({
  settleQueuedLeveragedRedeems: vi.fn(async () => ({
    claimsScanned: 0,
    settled: [],
    unwindAttempted: [],
    unwindSkipped: [],
  })),
}))

import type { Db } from './db/service.js'
import {
  isMemberActivity,
  LAZY_KEEPER_INTERVAL_MS,
  resetLazyKeeperForTests,
  runHousekeepingTasks,
  runLazyKeeperPass,
} from './lazy-keeper.js'
import { settleQueuedLeveragedRedeems } from './leveraged/settle-queued.js'
import { syncUserHistoric } from './member-stats.js'
import { syncPrices } from './price-sync.js'
import { runStrategyPass } from './strategy-delegate.js'
import { syncTokenPrices } from './token-price-sync.js'
import { reconcileTontineDonations } from './tontine-reconcile.js'
import { processQueuedRedeems } from './wrapped-reconcile.js'

const db = {} as Db

beforeEach(() => {
  vi.clearAllMocks()
  resetLazyKeeperForTests()
})

describe('isMemberActivity', () => {
  describe('expected behavior', () => {
    it('should count successful member reads and writes as activity', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT
      const result = isMemberActivity('GET', '/fims/ledger', 200)
      const result1 = isMemberActivity('POST', '/fims/wrapped/redeem', 200)
      const result2 = isMemberActivity('GET', '/media/xyz', 302)

      // ASSERT
      expect(result).toBe(true)
      expect(result1).toBe(true)
      expect(result2).toBe(true)
    })
  })

  describe('unexpected behavior', () => {
    it('should not count automated keeper, monitor and webhook traffic', () => {
      // ARRANGE
      expect.assertions(6)

      // ACT
      const result = isMemberActivity('POST', '/fims/strategy/delegate-run', 200)
      const result1 = isMemberActivity('GET', '/fims/strategy/status', 200)
      const result2 = isMemberActivity('POST', '/fims/chain/webhook', 200)
      const result3 = isMemberActivity('POST', '/fims/leveraged/keeper-run', 200)
      const result4 = isMemberActivity('GET', '/fims/leveraged/status', 200)
      const result5 = isMemberActivity('POST', '/fims/leveraged/redeem', 200)

      // ASSERT
      expect(result).toBe(false)
      expect(result1).toBe(false)
      expect(result2).toBe(false)
      expect(result3).toBe(false)
      expect(result4).toBe(false)
      expect(result5).toBe(true)
    })

    it('should not count failed responses, other methods or foreign paths', () => {
      // ARRANGE
      expect.assertions(4)

      // ACT
      const result = isMemberActivity('GET', '/fims/ledger', 401)
      const result1 = isMemberActivity('DELETE', '/fims/ledger', 200)
      const result2 = isMemberActivity('GET', '/health', 200)
      const result3 = isMemberActivity('GET', '/fims/ledger', 429)

      // ASSERT
      expect(result).toBe(false)
      expect(result1).toBe(false)
      expect(result2).toBe(false)
      expect(result3).toBe(false)
    })
  })
})

describe('runLazyKeeperPass', () => {
  describe('expected behavior', () => {
    it('should run the strategy pass then every housekeeping task', async () => {
      // ARRANGE
      expect.assertions(8)

      // ACT
      const result = await runLazyKeeperPass(db)

      // ASSERT
      expect(result).toBe('done')
      expect(runStrategyPass).toHaveBeenCalledTimes(1)
      expect(processQueuedRedeems).toHaveBeenCalledTimes(1)
      expect(settleQueuedLeveragedRedeems).toHaveBeenCalledTimes(1)
      expect(reconcileTontineDonations).toHaveBeenCalledTimes(1)
      expect(syncPrices).toHaveBeenCalledTimes(1)
      expect(syncTokenPrices).toHaveBeenCalledTimes(1)
      expect(syncUserHistoric).toHaveBeenCalledTimes(1)
    })

    it('should skip passes started within the throttle interval', async () => {
      // ARRANGE
      expect.assertions(3)
      const start = Date.now()

      // ACT
      const result = await runLazyKeeperPass(db, start)
      const result1 = await runLazyKeeperPass(db, start + LAZY_KEEPER_INTERVAL_MS - 1)
      const result2 = await runLazyKeeperPass(db, start + LAZY_KEEPER_INTERVAL_MS)

      // ASSERT
      expect(result).toBe('done')
      expect(result1).toBe('throttled')
      expect(result2).toBe('done')
    })

    it('should let operations bypass the throttle interval', async () => {
      // ARRANGE
      expect.assertions(4)
      const start = Date.now()

      // ACT
      const result = await runLazyKeeperPass(db, start, false)
      const result1 = await runLazyKeeperPass(db, start + 1000, false)
      const result2 = await runLazyKeeperPass(db, start + 2000, true)

      // ASSERT
      expect(result).toBe('done')
      expect(result1).toBe('throttled')
      expect(result2).toBe('done')
      expect(processQueuedRedeems).toHaveBeenCalledTimes(2)
    })

    it('should settle a mid-pass operation exactly once without overlapping runs', async () => {
      // ARRANGE
      expect.assertions(3)
      let releaseGate!: () => void
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve
      })
      vi.mocked(processQueuedRedeems).mockImplementationOnce(async () => {
        await gate
        return { attempted: 0, settled: 0 }
      })

      // ACT
      const first = runLazyKeeperPass(db, Date.now(), false)
      await new Promise((resolve) => setImmediate(resolve))
      const operation = runLazyKeeperPass(db, Date.now(), true)
      const operation1 = runLazyKeeperPass(db, Date.now(), true)
      releaseGate()
      const [result, result1] = await Promise.all([first, operation, operation1])

      // ASSERT — the first pass reruns once for the queued operations, so
      // redeems are attempted twice in total despite two mid-pass operations.
      expect(result).toBe('done')
      expect(result1).toBe('done')
      expect(processQueuedRedeems).toHaveBeenCalledTimes(2)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should still run housekeeping when the strategy pass fails', async () => {
      // ARRANGE
      expect.assertions(2)
      vi.mocked(runStrategyPass).mockRejectedValueOnce(new Error('chain down'))

      // ACT
      const result = await runLazyKeeperPass(db)

      // ASSERT
      expect(result).toBe('done')
      expect(processQueuedRedeems).toHaveBeenCalledTimes(1)
    })
  })
})

describe('runHousekeepingTasks', () => {
  describe('unexpected behavior', () => {
    it('should isolate a failing task and keep running the others', async () => {
      // ARRANGE
      expect.assertions(3)
      vi.mocked(reconcileTontineDonations).mockRejectedValueOnce(new Error('rpc timeout'))

      // ACT
      const result = await runHousekeepingTasks(db, () => {})

      // ASSERT
      expect(result).toEqual(['tontine'])
      expect(syncPrices).toHaveBeenCalledTimes(1)
      expect(syncUserHistoric).toHaveBeenCalledTimes(1)
    })
  })
})
