import { describe, expect, it } from 'vitest'
import { earnDepositShares, earnReceiveFloor, earnWithdrawAssets, type FimsEarnPool } from '../src/fims-earn.ts'

// Live jlEURC pool rates at writing time: 1 EURC mints ~0.949 shares,
// 1 share redeems ~1.0536 EURC.
const pool: FimsEarnPool = {
  convertToAssets: 1_053_616n,
  convertToShares: 949_113n,
  rateBps: 322,
}

describe('earn-deposit-shares', () => {
  describe('expected behavior', () => {
    it('should convert raw asset units into raw shares at the pool rate', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = earnDepositShares(pool, 100_000_000n)

      // ASSERT — 100 EURC × 0.949113 = 94.9113 jlEURC.
      expect(result).toBe(94_911_300n)
    })

    it('should floor sub-unit remainders like the pool does', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT — 1 raw unit mints 0.949 raw shares → floored to zero.
      const result = earnDepositShares(pool, 1n)

      // ASSERT
      expect(result).toBe(0n)
    })
  })
})

describe('earn-withdraw-assets', () => {
  describe('expected behavior', () => {
    it('should convert raw shares into raw asset units at the pool rate', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = earnWithdrawAssets(pool, 94_911_300n)

      // ASSERT — 94.9113 jlEURC × 1.053616 = 100.000064 EURC (the published
      // rates are not exact reciprocals — the round trip floors both ways).
      expect(result).toBe(100_000_064n)
    })
  })
})

describe('earn-receive-floor', () => {
  describe('expected behavior', () => {
    it('should keep 99 percent of the estimate', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = earnReceiveFloor(100_000_000n)

      // ASSERT
      expect(result).toBe(99_000_000n)
    })
  })
})
