import { describe, expect, it } from 'vitest'
import { FLIP_MINT, FSOL_MINT } from './config.js'
import {
  collateralRawForProductRaw,
  leveragedCarveRaw,
  leveragedCostBasisEur,
  leveragedProductForMint,
  productRawForCollateralRaw,
  redeemLiquidityDecision,
  redeemSplit,
} from './redeem-core.js'

describe('leveragedProductForMint', () => {
  describe('expected behavior', () => {
    it('should resolve fsol and flip mints', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const fsol = leveragedProductForMint(FSOL_MINT)
      const flip = leveragedProductForMint(FLIP_MINT)

      // ASSERT
      expect(fsol).toBe('fsol')
      expect(flip).toBe('flip')
    })

    it('should return null for an unknown mint', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = leveragedProductForMint('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')

      // ASSERT
      expect(result).toBeNull()
    })
  })
})

describe('unit conversion', () => {
  describe('expected behavior', () => {
    it('should convert fsol 1:1 in raw units since both mints carry 9 decimals', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = collateralRawForProductRaw('fsol', 5_000_000_000n)

      // ASSERT
      expect(result).toBe(5_000_000_000n)
    })

    it('should convert flip to jlp with a 10^3 shift since flip carries 9 decimals against jlp 6', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const collateral = collateralRawForProductRaw('flip', 5_000_000_000n)
      const back = productRawForCollateralRaw('flip', collateral)

      // ASSERT — 5 FLiP claim 5 JLP: 5e9 raw → 5e6 raw
      expect(collateral).toBe(5_000_000n)
      expect(back).toBe(5_000_000_000n)
    })

    it('should truncate dust below the collateral resolution rather than round up', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT — 1.999999999 FLiP worth of raw units claims at most 1.999999 JLP
      const result = collateralRawForProductRaw('flip', 1_999_999_999n)

      // ASSERT
      expect(result).toBe(1_999_999n)
    })
  })
})

describe('leveragedCarveRaw', () => {
  describe('expected behavior', () => {
    it('should carve 10 percent of the gain share in kind', () => {
      // ARRANGE — price doubled since entry: half of every unit is gain,
      // 10% of that is 5% of the amount.
      expect.assertions(1)

      // ACT
      const result = leveragedCarveRaw({ basisEur: 50, priceEur: 100, productRaw: 1_000_000_000n, tontineRate: 0.1 })

      // ASSERT
      expect(result).toBe(50_000_000n)
    })

    it('should carve nothing when the position is at or under cost', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const atCost = leveragedCarveRaw({ basisEur: 100, priceEur: 100, productRaw: 1_000_000_000n, tontineRate: 0.1 })
      const underCost = leveragedCarveRaw({
        basisEur: 120,
        priceEur: 100,
        productRaw: 1_000_000_000n,
        tontineRate: 0.1,
      })

      // ASSERT
      expect(atCost).toBe(0n)
      expect(underCost).toBe(0n)
    })

    it('should treat a null basis as zero so cost cannot be hidden', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT — whole value is gain: carve = 10% of the full amount
      const result = leveragedCarveRaw({ basisEur: null, priceEur: 100, productRaw: 1_000_000_000n, tontineRate: 0.1 })

      // ASSERT
      expect(result).toBe(100_000_000n)
    })

    it('should carve nothing on zero amount or zero rate', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const zeroAmount = leveragedCarveRaw({ basisEur: 50, priceEur: 100, productRaw: 0n, tontineRate: 0.1 })
      const zeroRate = leveragedCarveRaw({ basisEur: 50, priceEur: 100, productRaw: 1_000_000_000n, tontineRate: 0 })

      // ASSERT
      expect(zeroAmount).toBe(0n)
      expect(zeroRate).toBe(0n)
    })
  })
})

describe('leveragedCostBasisEur', () => {
  describe('expected behavior', () => {
    it('should compute the average buy price from deposit rows', () => {
      // ARRANGE — two buys: 10 units for 100 EUR then 10 units for 120 EUR
      expect.assertions(1)
      const rows = [
        { amount: 10, movement: -100, type: 'deposit' },
        { amount: 10, movement: -120, type: 'deposit' },
      ]

      // ACT
      const result = leveragedCostBasisEur(rows)

      // ASSERT — 220 EUR for 20 units = 11 EUR/unit
      expect(result).toBe(11)
    })

    it('should ignore gift rows so donated units cannot lower the basis', () => {
      // ARRANGE
      expect.assertions(1)
      const rows = [
        { amount: 10, movement: -100, type: 'deposit' },
        { amount: 10, movement: 0, type: 'donation' },
      ]

      // ACT
      const result = leveragedCostBasisEur(rows)

      // ASSERT — only the real buy counts: 100/10 = 10
      expect(result).toBe(10)
    })

    it('should report null when no priced inflow exists', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const empty = leveragedCostBasisEur([])
      const outflowsOnly = leveragedCostBasisEur([{ amount: -5, movement: 60, type: 'withdrawal' }])

      // ASSERT
      expect(empty).toBeNull()
      expect(outflowsOnly).toBeNull()
    })
  })
})

describe('redeemSplit', () => {
  describe('expected behavior', () => {
    it('should burn the net of carve and deliver collateral on the burned units only', () => {
      // ARRANGE — 100 FLiP at double cost basis: carve 5 units, burn 95,
      // collateral delivered for 95 JLP (decimal shift applied).
      expect.assertions(3)

      // ACT
      const result = redeemSplit({
        basisEur: 50,
        priceEur: 100,
        product: 'flip',
        productRaw: 100_000_000_000n,
        tontineRate: 0.1,
      })

      // ASSERT
      expect(result.carveRaw).toBe(5_000_000_000n)
      expect(result.burnRaw).toBe(95_000_000_000n)
      expect(result.collateralRaw).toBe(95_000_000n)
    })

    it('should keep the backing invariant exact: carve stays as tontine claims inside the system', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = redeemSplit({
        basisEur: null,
        priceEur: 100,
        product: 'fsol',
        productRaw: 1_000_000_000n,
        tontineRate: 0.1,
      })

      // ASSERT — burn 0.9 + carve 0.1 = 1.0 total units accounted for
      expect(result.burnRaw + result.carveRaw).toBe(1_000_000_000n)
    })
  })
})

describe('redeemLiquidityDecision', () => {
  describe('expected behavior', () => {
    it('should settle when the float covers the collateral and queue otherwise', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT & ASSERT
      expect(redeemLiquidityDecision(100n, 100n)).toBe('settle')
      expect(redeemLiquidityDecision(101n, 100n)).toBe('queue')
      expect(redeemLiquidityDecision(99n, 100n)).toBe('settle')
    })
  })
})
