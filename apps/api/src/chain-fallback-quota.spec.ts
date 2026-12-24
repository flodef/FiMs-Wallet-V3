import { describe, expect, it } from 'vitest'
import {
  CHAIN_FALLBACK_GLOBAL,
  CHAIN_FALLBACK_PER_IP,
  chainRpcFallbackAllowed,
  chainRpcFallbackDecision,
  consumeChainFallbackQuota,
} from './chain-fallback-quota.js'
import { DatabaseError } from './db/service.js'

// Each test runs in its own 10-minute window so the module-level counters
// never leak between tests.
let windowIndex = 1000
const freshNow = () => {
  windowIndex += 1
  return windowIndex * 10 * 60 * 1000
}

describe('consume-chain-fallback-quota', () => {
  describe('expected behavior', () => {
    it('should allow a batch under the limit and charge its size', () => {
      // ARRANGE
      expect.assertions(3)
      const now = freshNow()

      // ACT
      const result1 = consumeChainFallbackQuota({ calls: [{}, {}], ip: '1.1.1.1', now })
      for (let i = 0; i < 29; i++) consumeChainFallbackQuota({ calls: [{}, {}], ip: '1.1.1.1', now })
      const result2 = consumeChainFallbackQuota({ calls: [{}], ip: '1.1.1.1', now })
      const result3 = consumeChainFallbackQuota({ calls: [{}], ip: '1.1.1.1', now })

      // ASSERT — 2 + 58 = 60 = the IP limit exactly
      expect(result1).toBe(true)
      expect(result2).toBe(false)
      expect(result3).toBe(false)
    })

    it('should enforce the per-IP limit independently per IP', () => {
      // ARRANGE
      expect.assertions(2)
      const now = freshNow()

      // ACT
      consumeChainFallbackQuota({ calls: new Array(CHAIN_FALLBACK_PER_IP).fill({}), ip: '2.2.2.2', now })
      const result1 = consumeChainFallbackQuota({ calls: [{}], ip: '2.2.2.2', now })
      const result2 = consumeChainFallbackQuota({ calls: [{}], ip: '2.2.2.3', now })

      // ASSERT
      expect(result1).toBe(false)
      expect(result2).toBe(true)
    })

    it('should enforce the global limit across all IPs', () => {
      // ARRANGE
      expect.assertions(2)
      const now = freshNow()

      // ACT — 10 IPs x 60 calls = the global budget exactly
      for (let n = 0; n < CHAIN_FALLBACK_GLOBAL / CHAIN_FALLBACK_PER_IP; n++) {
        consumeChainFallbackQuota({ calls: new Array(CHAIN_FALLBACK_PER_IP).fill({}), ip: `10.0.0.${n}`, now })
      }
      const result1 = consumeChainFallbackQuota({ calls: [{}], ip: '10.0.1.1', now })
      const result2 = consumeChainFallbackQuota({ calls: [{}], ip: '10.0.0.0', now })

      // ASSERT — even an IP with remaining per-IP budget is stopped by the global ceiling
      expect(result1).toBe(false)
      expect(result2).toBe(false)
    })

    it('should not charge the budget when a request is denied', () => {
      // ARRANGE
      expect.assertions(2)
      const now = freshNow()

      // ACT — 59 consumed, a batch of 2 is denied (59 + 2 > 60), a batch of 1 must still pass
      consumeChainFallbackQuota({ calls: new Array(CHAIN_FALLBACK_PER_IP - 1).fill({}), ip: '3.3.3.3', now })
      const result1 = consumeChainFallbackQuota({ calls: [{}, {}], ip: '3.3.3.3', now })
      const result2 = consumeChainFallbackQuota({ calls: [{}], ip: '3.3.3.3', now })

      // ASSERT
      expect(result1).toBe(false)
      expect(result2).toBe(true)
    })

    it('should reset the counters when the window rolls over', () => {
      // ARRANGE
      expect.assertions(2)
      const now = freshNow()

      // ACT
      consumeChainFallbackQuota({ calls: new Array(CHAIN_FALLBACK_PER_IP).fill({}), ip: '4.4.4.4', now })
      const result1 = consumeChainFallbackQuota({ calls: [{}], ip: '4.4.4.4', now })
      const result2 = consumeChainFallbackQuota({ calls: [{}], ip: '4.4.4.4', now: now + 10 * 60 * 1000 })

      // ASSERT
      expect(result1).toBe(false)
      expect(result2).toBe(true)
    })

    it('should deny new IPs when the map is full while existing IPs still work', () => {
      // ARRANGE
      expect.assertions(2)
      const now = freshNow()

      // ACT — zero-cost empty batches register 5000 live IPs without burning the global budget
      for (let n = 0; n < 5000; n++) consumeChainFallbackQuota({ calls: [], ip: `192.168.${n >> 8}.${n & 255}`, now })
      const result1 = consumeChainFallbackQuota({ calls: [{}], ip: '203.0.113.1', now })
      const result2 = consumeChainFallbackQuota({ calls: [{}], ip: '192.168.0.0', now })

      // ASSERT
      expect(result1).toBe(false)
      expect(result2).toBe(true)
    })
  })
})

describe('chain-rpc-fallback-allowed', () => {
  describe('expected behavior', () => {
    it('should allow batches of getBalance and getTokenAccountsByOwner only', () => {
      // ARRANGE
      expect.assertions(3)
      const balance = { method: 'getBalance' }
      const tokenAccounts = { method: 'getTokenAccountsByOwner' }
      const send = { method: 'sendTransaction' }

      // ACT
      const result1 = chainRpcFallbackAllowed([balance])
      const result2 = chainRpcFallbackAllowed([balance, tokenAccounts])
      const result3 = chainRpcFallbackAllowed([send])

      // ASSERT
      expect(result1).toBe(true)
      expect(result2).toBe(true)
      expect(result3).toBe(false)
    })

    it('should reject a mixed batch with one non-fallback method', () => {
      // ARRANGE
      expect.assertions(2)
      const balance = { method: 'getBalance' }

      // ACT
      const result1 = chainRpcFallbackAllowed([balance, { method: 'getTransaction' }])
      const result2 = chainRpcFallbackAllowed([balance, { method: 'simulateTransaction' }])

      // ASSERT
      expect(result1).toBe(false)
      expect(result2).toBe(false)
    })
  })
})

describe('chain-rpc-fallback-decision', () => {
  describe('expected behavior', () => {
    it('should fall back only on infrastructure database errors', () => {
      // ARRANGE
      expect.assertions(3)
      const infra = new DatabaseError({ cause: new Error('Failed query: connection terminated') })
      const quota = new DatabaseError({ cause: new Error('exceeded the quota for your project') })
      const other = new DatabaseError({ cause: new Error('duplicate key value violates unique constraint') })

      // ACT
      const result1 = chainRpcFallbackDecision(infra)
      const result2 = chainRpcFallbackDecision(quota)
      const result3 = chainRpcFallbackDecision(other)

      // ASSERT
      expect(result1).toBe('fallback')
      expect(result2).toBe('fallback')
      expect(result3).toBe('unavailable')
    })

    it('should stay fail-closed on non-database errors', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result1 = chainRpcFallbackDecision(new Error('boom'))
      const result2 = chainRpcFallbackDecision(undefined)

      // ASSERT
      expect(result1).toBe('unavailable')
      expect(result2).toBe('unavailable')
    })
  })
})
