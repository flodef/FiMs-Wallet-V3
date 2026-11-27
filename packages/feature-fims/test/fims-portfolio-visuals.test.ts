import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  type FimsPortfolioVisualAsset,
  groupFimsPortfolioAllocation,
  resolveFimsDisplayedVolatility,
  weightedFimsPortfolioVolatility,
} from '../src/fims-portfolio-visuals.ts'

function asset(input: Partial<FimsPortfolioVisualAsset> & Pick<FimsPortfolioVisualAsset, 'mint' | 'valueEur'>) {
  return {
    priceEur: 1,
    symbol: input.mint,
    volatility: null,
    ...input,
  } satisfies FimsPortfolioVisualAsset
}

describe('fims-portfolio-visuals', () => {
  describe('expected behavior', () => {
    it('should group allocation slices below one percent into other', () => {
      // ARRANGE
      expect.assertions(4)
      const assets = [
        asset({ mint: 'AAA', valueEur: 97 }),
        asset({ mint: 'BBB', valueEur: 2 }),
        asset({ mint: 'CCC', valueEur: 0.3 }),
        asset({ mint: 'CCC', valueEur: 0.2 }),
      ]

      // ACT
      const result = groupFimsPortfolioAllocation(assets, 'Other')

      // ASSERT
      expect(result.slices.map((slice) => slice.mint)).toEqual(['AAA', 'BBB', 'other'])
      expect(result.slices[2]?.valueEur).toBe(0.5)
      expect(result.slices[2]?.isOther).toBe(true)
      expect(result.totalValue).toBe(99.5)
    })

    it('should weight volatility by value while excluding unknown volatility', () => {
      // ARRANGE
      expect.assertions(1)
      const assets = [
        asset({ mint: 'AAA', valueEur: 100, volatility: 0.4 }),
        asset({ mint: 'BBB', valueEur: 100, volatility: null }),
        asset({ mint: 'CCC', valueEur: 100, volatility: 0 }),
      ]

      // ACT
      const result = weightedFimsPortfolioVolatility(assets)

      // ASSERT
      expect(result).toBe(0.2)
    })

    it('should use the selected token volatility instead of the portfolio volatility', () => {
      // ARRANGE
      expect.assertions(2)
      const selected = asset({ mint: 'AAA', valueEur: 100, volatility: 0.8 })
      const unknownSelected = asset({ mint: 'BBB', valueEur: 100, volatility: null })

      // ACT
      const result = resolveFimsDisplayedVolatility(selected, 0.2)
      const result1 = resolveFimsDisplayedVolatility(unknownSelected, 0.2)

      // ASSERT
      expect(result).toBe(0.8)
      expect(result1).toBe(0.2)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should return empty allocation and null volatility for an empty wallet', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT
      const result = groupFimsPortfolioAllocation([], 'Other')
      const result1 = weightedFimsPortfolioVolatility([])

      // ASSERT
      expect(result.slices).toEqual([])
      expect(result.totalValue).toBe(0)
      expect(result1).toBeNull()
    })
  })
})
