import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatPreciseCurrency, formatShortCurrency, getPrecision } from '../src/fims-format.ts'

describe('getPrecision', () => {
  describe('expected behavior', () => {
    it('should clamp values above 10 to two decimals', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result = getPrecision(56.735)
      const result1 = getPrecision(10)

      // ASSERT
      expect(result).toBe(2)
      expect(result1).toBe(2)
    })

    it('should keep significant digits of small prices and trim trailing zeros', () => {
      // ARRANGE
      expect.assertions(4)

      // ACT
      const result = getPrecision(1.1951)
      const result1 = getPrecision(3.515)
      const result2 = getPrecision(1.2)
      const result3 = getPrecision(0.0025)

      // ASSERT
      expect(result).toBe(3)
      expect(result1).toBe(3)
      expect(result2).toBe(1)
      expect(result3).toBe(4)
    })

    it('should report zero for exact integers and zero', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result = getPrecision(0)
      const result1 = getPrecision(5)

      // ASSERT
      expect(result).toBe(0)
      expect(result1).toBe(0)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should treat negative values by their magnitude', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = getPrecision(-85.71)

      // ASSERT
      expect(result).toBe(2)
    })
  })
})

describe('formatShortCurrency', () => {
  describe('expected behavior', () => {
    it('should suffix thousands with K and trim decimals', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result = formatShortCurrency(1000)
      const result1 = formatShortCurrency(1500)

      // ASSERT — separators are locale-dependent; assert the shape
      expect(result).toMatch(/1\s?K/)
      expect(result1).toMatch(/1[.,]5\s?K/)
    })

    it('should suffix millions with M and keep plain values untouched', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result = formatShortCurrency(2_500_000)
      const result1 = formatShortCurrency(800)

      // ASSERT
      expect(result).toMatch(/2[.,]5\s?M/)
      expect(result1).not.toContain('K')
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should convert into the display currency before scaling', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT — 900 EUR at 2 USD per EUR is 1800 USD → 1,8K
      const result = formatShortCurrency(900, 'USD', { sol: 0, usd: 2 })

      // ASSERT
      expect(result).toMatch(/1[.,]8\s?K/)
    })
  })
})

describe('formatPreciseCurrency min precision', () => {
  describe('expected behavior', () => {
    it('should distinguish close FiMs prices when the tick step demands more decimals', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result = formatPreciseCurrency(1.1947, 'EUR', undefined, 4)
      const result1 = formatPreciseCurrency(1.1951, 'EUR', undefined, 4)

      // ASSERT
      expect(result).not.toBe(result1)
      expect(result).toContain('1947')
    })
  })
})
