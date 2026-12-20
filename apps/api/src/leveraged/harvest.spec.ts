import { describe, expect, it } from 'vitest'
import { planHarvestSweep } from './harvest.js'

describe('planHarvestSweep', () => {
  describe('expected behavior', () => {
    it('should sweep the excess above the debt floor', () => {
      // ARRANGE
      expect.assertions(1)
      // 1000 stable vs 500 debt, margin 15% → floor 575, excess 425
      const input = { margin: 0.15, minActionUsd: 25, stableDepositsUsd: 1000, totalDebtUsd: 500 }

      // ACT
      const result = planHarvestSweep(input)

      // ASSERT
      expect(result).toBeCloseTo(425, 10)
    })

    it('should sweep everything when there is no debt', () => {
      // ARRANGE — no leveraged positions: the floor is zero, the whole leg is
      // sweepable (it only exists because debt created it).
      expect.assertions(1)
      const input = { margin: 0.15, minActionUsd: 25, stableDepositsUsd: 100, totalDebtUsd: 0 }

      // ACT
      const result = planHarvestSweep(input)

      // ASSERT
      expect(result).toBeCloseTo(100, 10)
    })

    it('should sweep nothing when deposits sit exactly at the floor', () => {
      // ARRANGE — post-sweep state: excess is zero, self-throttling.
      expect.assertions(1)
      const input = { margin: 0.15, minActionUsd: 25, stableDepositsUsd: 575, totalDebtUsd: 500 }

      // ACT
      const result = planHarvestSweep(input)

      // ASSERT
      expect(result).toBe(0)
    })

    it('should sweep nothing when deposits are below the floor', () => {
      // ARRANGE — borrow cost outpaced yield: harvest must never eat the floor.
      expect.assertions(1)
      const input = { margin: 0.15, minActionUsd: 25, stableDepositsUsd: 500, totalDebtUsd: 500 }

      // ACT
      const result = planHarvestSweep(input)

      // ASSERT
      expect(result).toBe(0)
    })

    it('should filter dust below the minimum action size', () => {
      // ARRANGE — excess exists but is smaller than the tx cost threshold.
      expect.assertions(1)
      const input = { margin: 0.15, minActionUsd: 25, stableDepositsUsd: 590, totalDebtUsd: 500 }

      // ACT
      const result = planHarvestSweep(input)

      // ASSERT
      expect(result).toBe(0)
    })

    it('should sweep exactly at the minimum action boundary', () => {
      // ARRANGE
      expect.assertions(1)
      const input = { margin: 0.15, minActionUsd: 25, stableDepositsUsd: 600, totalDebtUsd: 500 }

      // ACT
      const result = planHarvestSweep(input)

      // ASSERT
      expect(result).toBeCloseTo(25, 10)
    })
  })
})
