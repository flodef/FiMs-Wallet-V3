import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  mergeSimplePositions,
  type SimpleAssetPosition,
  type SimpleMergeChainItem,
} from '../src/simple-merge-positions.ts'

const FIMS_MINT = 'D84wZMJRoievKkRaquXXrYSMuU5mA46RznCSrJ9HSK1u'
const SOL_MINT = 'So11111111111111111111111111111111111111112'
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const RANDOM_MINT = 'RandoMint111111111111111111111111111111111'

const fundPosition = (overrides: Partial<SimpleAssetPosition> = {}): SimpleAssetPosition => ({
  currentValue: 800,
  icon: null,
  invested: 700,
  label: 'FiMs Token',
  mint: FIMS_MINT,
  pnl: 100,
  price: 1.2,
  symbol: 'FiMs',
  units: 670,
  volatility: 0,
  ...overrides,
})

const chainItem = (overrides: Partial<SimpleMergeChainItem> = {}): SimpleMergeChainItem => ({
  balance: 62_000_000n,
  decimals: 9,
  metadata: { icon: null, name: 'Solana', symbol: 'SOL' },
  mint: SOL_MINT,
  valueEur: 3.5,
  ...overrides,
})

describe('mergeSimplePositions', () => {
  describe('expected behavior', () => {
    it('should keep the SOL row even when the token list serves the SOL address', () => {
      // ARRANGE
      expect.assertions(2)
      const tokenList = [
        { address: SOL_MINT, symbol: 'SOL', volatility: 0.896 },
        { address: FIMS_MINT, symbol: 'FiMs', volatility: 0 },
      ]

      // ACT
      const result = mergeSimplePositions({ chainItems: [chainItem()], fundPositions: [fundPosition()], tokenList })

      // ASSERT
      expect(result.some((p) => p.symbol === 'SOL')).toBe(true)
      expect(result.find((p) => p.symbol === 'SOL')?.volatility).toBe(0.896)
    })

    it('should not double-count on-chain fund tokens already in the positions', () => {
      // ARRANGE
      expect.assertions(2)
      const chain = chainItem({ mint: FIMS_MINT, valueEur: 500 })

      // ACT
      const result = mergeSimplePositions({ chainItems: [chain], fundPositions: [fundPosition()], tokenList: [] })

      // ASSERT
      expect(result.filter((p) => p.mint === FIMS_MINT)).toHaveLength(1)
      expect(result[0]?.currentValue).toBe(800)
    })

    it('should not duplicate a non-fund mint already present in fund positions', () => {
      // ARRANGE
      expect.assertions(1)
      const positions = [fundPosition({ mint: RANDOM_MINT, symbol: 'RND' })]
      const chain = chainItem({ mint: RANDOM_MINT, valueEur: 50 })

      // ACT
      const result = mergeSimplePositions({ chainItems: [chain], fundPositions: positions, tokenList: [] })

      // ASSERT
      expect(result.filter((p) => p.mint === RANDOM_MINT)).toHaveLength(1)
    })

    it('should sort every row by value descending', () => {
      // ARRANGE
      expect.assertions(3)
      const chain = [
        chainItem({ mint: SOL_MINT, valueEur: 3.5 }),
        chainItem({ metadata: { name: 'Big', symbol: 'BIG' }, mint: RANDOM_MINT, valueEur: 9000 }),
      ]

      // ACT
      const result = mergeSimplePositions({ chainItems: chain, fundPositions: [fundPosition()], tokenList: [] })

      // ASSERT
      expect(result[0]?.currentValue).toBe(9000)
      expect(result[1]?.currentValue).toBe(800)
      expect(result[2]?.currentValue).toBe(3.5)
    })

    it('should give stablecoins a zero volatility and unknown mints a null one', () => {
      // ARRANGE
      expect.assertions(2)
      const chain = [
        chainItem({ metadata: { name: 'USD Coin', symbol: 'USDC' }, mint: USDC_MINT, valueEur: 20 }),
        chainItem({ metadata: { name: 'X', symbol: 'X' }, mint: RANDOM_MINT, valueEur: 20 }),
      ]

      // ACT
      const result = mergeSimplePositions({ chainItems: chain, fundPositions: [], tokenList: [] })

      // ASSERT
      expect(result.find((p) => p.mint === USDC_MINT)?.volatility).toBe(0)
      expect(result.find((p) => p.mint === RANDOM_MINT)?.volatility).toBeNull()
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should drop items with a null value or worth less than a cent', () => {
      // ARRANGE
      expect.assertions(1)
      const chain = [
        chainItem({ mint: SOL_MINT, valueEur: null }),
        chainItem({ mint: RANDOM_MINT, valueEur: 0.009 }),
        chainItem({
          metadata: { name: 'Dust', symbol: 'DUST' },
          mint: 'DustMint1111111111111111111111111111111111',
          valueEur: 0,
        }),
      ]

      // ACT
      const result = mergeSimplePositions({ chainItems: chain, fundPositions: [], tokenList: [] })

      // ASSERT
      expect(result).toHaveLength(0)
    })
  })
})

describe('merge-simple-positions exited positions', () => {
  describe('expected behavior', () => {
    it('should drop a fully exited fund position (units <= 0)', () => {
      // ARRANGE
      expect.assertions(2)
      const exited = {
        currentValue: 0,
        icon: null,
        invested: 100,
        label: null,
        mint: null,
        pnl: -100,
        price: null,
        symbol: 'FLiP',
        units: 0,
        volatility: null,
      }
      const live = {
        currentValue: 50,
        icon: null,
        invested: 40,
        label: null,
        mint: null,
        pnl: 10,
        price: 1,
        symbol: 'FiMs',
        units: 50,
        volatility: 0,
      }

      // ACT
      const result = mergeSimplePositions({ chainItems: [], fundPositions: [exited, live], tokenList: [] })

      // ASSERT
      expect(result).toHaveLength(1)
      expect(result[0]?.symbol).toBe('FiMs')
    })
  })
})
