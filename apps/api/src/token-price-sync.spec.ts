import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TokenPriceRow } from './token-price-sync.ts'
import { computeTokenPriceUpdates } from './token-price-sync.ts'

const EURC = 'HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr'
const JUPSOL = 'jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v'
const JLP = '27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4'
const NOW = new Date('2026-12-15T12:00:00Z')

const row = (input: Partial<TokenPriceRow>): TokenPriceRow =>
  ({
    address: 'mint',
    description: null,
    duration: 10,
    inceptionPrice: 1,
    inceptionRatio: 0,
    label: 'Token',
    symbol: 'AAA',
    updatedAt: new Date('2026-12-15T11:00:00Z'),
    value: 1,
    volatility: null,
    yearlyYield: 0,
    ...input,
  }) as TokenPriceRow

const payload = (entries: Record<string, { liquidity?: number; usdPrice?: number }>) => entries

describe('compute-token-price-updates', () => {
  describe('expected behavior', () => {
    it('should convert Jupiter USD prices into EUR with EURC as the anchor', () => {
      // ARRANGE
      expect.assertions(1)
      const rows = [row({ address: 'token-mint', symbol: 'AAA', value: null })]
      const jupiter = payload({
        [EURC]: { liquidity: 1_000_000, usdPrice: 1.25 },
        'token-mint': { liquidity: 50_000, usdPrice: 2.5 },
      })

      // ACT
      const result = computeTokenPriceUpdates({ jupiter, now: NOW, rows, sheetFimsValue: null })

      // ASSERT
      expect(result.updates[0]?.value).toBeCloseTo(2)
    })

    it('should value EURC at exactly one EUR', () => {
      // ARRANGE
      expect.assertions(1)
      const rows = [row({ address: EURC, symbol: 'EURC' })]
      const jupiter = payload({ [EURC]: { liquidity: 1_000_000, usdPrice: 1.09 } })

      // ACT
      const result = computeTokenPriceUpdates({ jupiter, now: NOW, rows, sheetFimsValue: null })

      // ASSERT
      expect(result.updates[0]?.value).toBe(1)
    })

    it('should proxy FSOL and FLiP through JUPSOL and JLP', () => {
      // ARRANGE
      expect.assertions(2)
      const rows = [
        row({ address: 'fsol-mint', symbol: 'FSOL', value: null }),
        row({ address: 'flip-mint', symbol: 'FLiP', value: null }),
      ]
      const jupiter = payload({
        [EURC]: { liquidity: 1_000_000, usdPrice: 1.1 },
        [JUPSOL]: { liquidity: 100_000, usdPrice: 110 },
        [JLP]: { liquidity: 100_000, usdPrice: 4.4 },
      })

      // ACT
      const result = computeTokenPriceUpdates({ jupiter, now: NOW, rows, sheetFimsValue: null })

      // ASSERT
      expect(result.updates.find((u) => u.symbol === 'FSOL')?.value).toBeCloseTo(100)
      expect(result.updates.find((u) => u.symbol === 'FLiP')?.value).toBeCloseTo(4)
    })

    it('should price FiMs from the Sheet NAV independently of Jupiter', () => {
      // ARRANGE
      expect.assertions(1)
      const rows = [row({ address: 'fims-mint', symbol: 'FiMs', value: null })]
      const jupiter = payload({ [EURC]: { liquidity: 1_000_000, usdPrice: 1.1 } })

      // ACT
      const result = computeTokenPriceUpdates({ jupiter, now: NOW, rows, sheetFimsValue: 12.34 })

      // ASSERT
      expect(result.updates[0]?.value).toBe(12.34)
    })

    it('should extend duration and derive inception ratio and yearly yield', () => {
      // ARRANGE — old updated_at 11:00 and duration 10 days put inception at
      // 2026-12-05 11:00; at noon the duration is 10d + 1h.
      expect.assertions(3)
      const rows = [row({ inceptionPrice: 1, value: 1 })]
      const jupiter = payload({
        [EURC]: { liquidity: 1_000_000, usdPrice: 1 },
        mint: { liquidity: 100_000, usdPrice: 1.1 },
      })

      // ACT
      const result = computeTokenPriceUpdates({ jupiter, now: NOW, rows, sheetFimsValue: null })
      const update = result.updates[0]

      // ASSERT
      expect(update?.duration).toBeCloseTo(10 + 1 / 24)
      expect(update?.inceptionRatio).toBeCloseTo(0.1)
      expect(update?.yearlyYield).toBeCloseTo((0.1 / (10 + 1 / 24)) * 365.25)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should skip liquidity under the floor', () => {
      // ARRANGE
      expect.assertions(2)
      const rows = [row({ address: 'thin', symbol: 'THIN' })]
      const jupiter = payload({
        [EURC]: { liquidity: 1_000_000, usdPrice: 1 },
        thin: { liquidity: 9_999, usdPrice: 2 },
      })

      // ACT
      const result = computeTokenPriceUpdates({ jupiter, now: NOW, rows, sheetFimsValue: null })

      // ASSERT
      expect(result.updates).toHaveLength(0)
      expect(result.skipped[0]).toContain('liquidity')
    })

    it('should trip the circuit breaker on a fresh large move', () => {
      // ARRANGE
      expect.assertions(2)
      const rows = [row({ updatedAt: new Date('2026-12-15T11:30:00Z'), value: 1 })]
      const jupiter = payload({
        [EURC]: { liquidity: 1_000_000, usdPrice: 1 },
        mint: { liquidity: 100_000, usdPrice: 1.3 },
      })

      // ACT
      const result = computeTokenPriceUpdates({ jupiter, now: NOW, rows, sheetFimsValue: null })

      // ASSERT
      expect(result.updates).toHaveLength(0)
      expect(result.skipped[0]).toContain('circuit breaker')
    })

    it('should trip the tighter circuit breaker on a fresh USD stable move', () => {
      // ARRANGE
      expect.assertions(2)
      const rows = [row({ symbol: 'USDC', updatedAt: new Date('2026-12-15T11:30:00Z'), value: 0.9 })]
      const jupiter = payload({
        [EURC]: { liquidity: 1_000_000, usdPrice: 1 },
        mint: { liquidity: 100_000, usdPrice: 0.94 },
      })

      // ACT
      const result = computeTokenPriceUpdates({ jupiter, now: NOW, rows, sheetFimsValue: null })

      // ASSERT — 0.94 / 0.9 − 1 ≈ 4.4%, above the 3% stable threshold.
      expect(result.updates).toHaveLength(0)
      expect(result.skipped[0]).toContain('circuit breaker')
    })

    it('should accept a large move when the previous value is older than 24 hours', () => {
      // ARRANGE
      expect.assertions(1)
      const rows = [row({ updatedAt: new Date('2026-12-13T11:00:00Z'), value: 1 })]
      const jupiter = payload({
        [EURC]: { liquidity: 1_000_000, usdPrice: 1 },
        mint: { liquidity: 100_000, usdPrice: 2 },
      })

      // ACT
      const result = computeTokenPriceUpdates({ jupiter, now: NOW, rows, sheetFimsValue: null })

      // ASSERT
      expect(result.updates).toHaveLength(1)
    })

    it('should abort the whole run when EURC is missing', () => {
      // ARRANGE
      expect.assertions(2)
      const rows = [row({ address: 'token-mint', symbol: 'AAA' })]
      const jupiter = payload({ 'token-mint': { liquidity: 100_000, usdPrice: 2 } })

      // ACT
      const result = computeTokenPriceUpdates({ jupiter, now: NOW, rows, sheetFimsValue: null })

      // ASSERT
      expect(result.aborted).toBe(true)
      expect(result.updates).toHaveLength(0)
    })
  })
})

describe('compute-token-price-updates FUSD rule', () => {
  describe('expected behavior', () => {
    it('should price FUSD as backing-per-share times the USDG EUR price', () => {
      // ARRANGE
      expect.assertions(1)
      const rows = [row({ address: 'fusd-mint', symbol: 'FUSD', value: null })]
      const jupiter = payload({
        '2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH': { liquidity: 1_000_000, usdPrice: 1.0 },
        [EURC]: { liquidity: 1_000_000, usdPrice: 1.25 },
      })

      // ACT — backingPerShare 1.12 USDG, USDG = $1, EURC = $1.25 → 1.12×1/1.25 = 0.896 EUR
      const result = computeTokenPriceUpdates({
        fusdBackingPerShare: 1.12,
        jupiter,
        now: NOW,
        rows,
        sheetFimsValue: null,
      })

      // ASSERT
      expect(result.updates.find((u) => u.symbol === 'FUSD')?.value).toBeCloseTo(0.896)
    })

    it('should not apply the liquidity floor to the backing-rate source', () => {
      // ARRANGE
      expect.assertions(1)
      const rows = [row({ address: 'fusd-mint', symbol: 'FUSD', value: null })]
      const jupiter = payload({
        '2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH': { liquidity: 1_000_000, usdPrice: 1.0 },
        [EURC]: { liquidity: 1_000_000, usdPrice: 1.25 },
      })

      // ACT — the FUSD row itself has no Jupiter entry (liquidity null)
      const result = computeTokenPriceUpdates({
        fusdBackingPerShare: 1.0,
        jupiter,
        now: NOW,
        rows,
        sheetFimsValue: null,
      })

      // ASSERT
      expect(result.updates.find((u) => u.symbol === 'FUSD')).toBeDefined()
    })

    it('should skip FUSD but keep other updates when the backing rate is unavailable', () => {
      // ARRANGE
      expect.assertions(2)
      const rows = [row({ address: 'fusd-mint', symbol: 'FUSD', value: null }), row({ address: EURC, symbol: 'EURC' })]
      const jupiter = payload({ [EURC]: { liquidity: 1_000_000, usdPrice: 1.25 } })

      // ACT
      const result = computeTokenPriceUpdates({
        fusdBackingPerShare: null,
        jupiter,
        now: NOW,
        rows,
        sheetFimsValue: null,
      })

      // ASSERT
      expect(result.updates.find((u) => u.symbol === 'FUSD')).toBeUndefined()
      expect(result.updates.find((u) => u.symbol === 'EURC')).toBeDefined()
    })
  })
})
