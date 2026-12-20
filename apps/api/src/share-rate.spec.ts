import { describe, expect, it } from 'vitest'
import {
  BOOTSTRAP_RATE_SCALED,
  backingPerShareScaled,
  backingUnitsForRedeem,
  productUnitsForDeposit,
  RATE_SCALE,
} from './share-rate.js'

describe('backingPerShareScaled', () => {
  describe('expected behavior', () => {
    it('should bootstrap at exactly 1 when supply is zero', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result = backingPerShareScaled(0n, 0n)
      const result2 = backingPerShareScaled(5_000_000n, 0n)

      // ASSERT
      expect(result).toBe(BOOTSTRAP_RATE_SCALED)
      expect(result2).toBe(BOOTSTRAP_RATE_SCALED)
    })

    it('should be exactly 1 when backing equals supply', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = backingPerShareScaled(100_000_000n, 100_000_000n)

      // ASSERT
      expect(result).toBe(RATE_SCALE)
    })

    it('should exceed 1 as yield accrues in the backing pool', () => {
      // ARRANGE
      expect.assertions(1)
      // +12% yield: backing 112, supply 100
      // ACT
      const result = backingPerShareScaled(112_000_000n, 100_000_000n)

      // ASSERT
      expect(result).toBe(1_120_000_000n)
    })

    it('should floor instead of rounding up', () => {
      // ARRANGE
      expect.assertions(1)
      // 1/3 backing per share — repeating decimal
      // ACT
      const result = backingPerShareScaled(1n, 3n)

      // ASSERT
      expect(result).toBe(333_333_333n)
    })

    it('should return zero when the backing is empty but supply exists', () => {
      // ARRANGE
      expect.assertions(1)
      // Total loss event — the rate must reflect it, not hide it.
      // ACT
      const result = backingPerShareScaled(0n, 100n)

      // ASSERT
      expect(result).toBe(0n)
    })
  })
})

describe('productUnitsForDeposit', () => {
  describe('expected behavior', () => {
    it('should mint backing-per-share units net of fee at the bootstrap rate', () => {
      // ARRANGE
      expect.assertions(1)
      // 100 USDG (6 decimals), rate 1.0, fee 0.5% → 99.5 FUSD
      const received = 100_000_000n
      const feeScaled = 995_000_000n

      // ACT
      const result = productUnitsForDeposit(received, RATE_SCALE, feeScaled)

      // ASSERT
      expect(result).toBe(99_500_000n)
    })

    it('should mint fewer units once the share has appreciated', () => {
      // ARRANGE
      expect.assertions(1)
      // 100 USDG, rate 1.12, fee 0.5% → 100×0.995/1.12 = 88.839285…
      const received = 100_000_000n
      const feeScaled = 995_000_000n

      // ACT
      const result = productUnitsForDeposit(received, 1_120_000_000n, feeScaled)

      // ASSERT
      expect(result).toBe(88_839_285n)
    })

    it('should return zero for a zero rate', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = productUnitsForDeposit(100_000_000n, 0n, 995_000_000n)

      // ASSERT
      expect(result).toBe(0n)
    })
  })
})

describe('backingUnitsForRedeem', () => {
  describe('expected behavior', () => {
    it('should round-trip a deposit at the same rate minus fees', () => {
      // ARRANGE
      expect.assertions(1)
      // Deposit 100 USDG at rate 1.0 → 99.5 FUSD; redeem them at rate 1.0
      // → 99.5×1×0.995 = 99.0025 USDG (fee paid twice, no free round-trip).
      const deposited = productUnitsForDeposit(100_000_000n, RATE_SCALE, 995_000_000n)

      // ACT
      const result = backingUnitsForRedeem(deposited, RATE_SCALE, 995_000_000n)

      // ASSERT
      expect(result).toBe(99_002_500n)
    })

    it('should return the appreciated value at redeem time', () => {
      // ARRANGE
      expect.assertions(1)
      // 99.5 FUSD redeemed at rate 1.12 → 99.5×1.12×0.995 = 110.90…
      const units = 99_500_000n

      // ACT
      const result = backingUnitsForRedeem(units, 1_120_000_000n, 995_000_000n)

      // ASSERT
      expect(result).toBe(110_882_800n)
    })
  })
})
