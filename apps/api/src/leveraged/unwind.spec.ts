import { describe, expect, it } from 'vitest'
import { isFullUnwind, sizeUnwind } from './unwind.js'

const POSITION = { collateralUsd: 100_000, debtUsd: 50_000, supplyUnits: 1_000 }

describe('sizeUnwind', () => {
  describe('expected behavior', () => {
    it('should size a partial proportional unwind keeping the ltv constant', () => {
      // ARRANGE
      expect.assertions(4)

      // ACT — need 100 of 1000 collateral units
      const result = sizeUnwind({ collateralUnits: 100, position: POSITION, stableUsd: 30_000 })

      // ASSERT — 10% of the position: repay 10% of the 50k debt
      expect(result).not.toBeNull()
      expect(result?.fraction).toBeCloseTo(0.1, 6)
      expect(result?.repayUsd).toBeCloseTo(5_000, 3)
      expect(result?.collateralUnits).toBeCloseTo(100, 6)
    })

    it('should cap a full unwind at the position size', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT — need more than the position holds
      const result = sizeUnwind({ collateralUnits: 2_000, position: POSITION, stableUsd: 100_000 })

      // ASSERT
      expect(result?.fraction).toBe(1)
      expect(result?.repayUsd).toBe(50_000)
    })

    it('should scale down to what the stable share can fund', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT — full proportional repay would cost 50k but only 25k is available
      const result = sizeUnwind({ collateralUnits: 1_000, position: POSITION, stableUsd: 25_000 })

      // ASSERT
      expect(result?.cappedBy).toBe('stable-liquidity')
      expect(result?.fraction).toBeCloseTo(0.5, 6)
      expect(result?.repayUsd).toBe(25_000)
    })

    it('should return null when there is nothing to unwind or no stables at all', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT & ASSERT
      expect(sizeUnwind({ collateralUnits: 0, position: POSITION, stableUsd: 10_000 })).toBeNull()
      expect(sizeUnwind({ collateralUnits: 100, position: POSITION, stableUsd: 0 })).toBeNull()
      expect(
        sizeUnwind({ collateralUnits: 100, position: { ...POSITION, supplyUnits: 0 }, stableUsd: 10_000 }),
      ).toBeNull()
    })
  })
})

describe('isFullUnwind', () => {
  describe('expected behavior', () => {
    it('should round fractions at or above 99.5 percent to a full unwind', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT & ASSERT
      expect(isFullUnwind(0.995)).toBe(true)
      expect(isFullUnwind(0.994)).toBe(false)
      expect(isFullUnwind(1)).toBe(true)
    })
  })
})

describe('unwindSteps — zero-debt positions', () => {
  describe('expected behavior', () => {
    it('should emit a bare collateral withdrawal without kamino or swap steps', async () => {
      // ARRANGE
      expect.assertions(3)
      const { sizeUnwind, unwindSteps } = await import('./unwind.js')
      const position = { collateralUsd: 100_000, debtUsd: 0, supplyUnits: 1_000 }
      const sizing = sizeUnwind({ collateralUnits: 100, position, stableUsd: 0 })
      if (!sizing) throw new Error('sizing should not be null')

      // ACT
      const steps = unwindSteps({ fullUnwind: false, position, sizing })

      // ASSERT — zero debt: repayUsd is 0, no stable funding needed
      expect(sizing?.repayUsd).toBe(0)
      expect(steps).toHaveLength(1)
      expect(steps[0]?.type).toBe('lend-operate')
    })
  })
})
