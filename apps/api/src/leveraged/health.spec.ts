import { describe, expect, it } from 'vitest'
import {
  backingUsd,
  computeLtv,
  type DecisionConfig,
  decideKeeperAction,
  harvestableUsd,
  liquidationHeadroom,
} from './health.js'

const CONFIG: DecisionConfig = { action: 0.6, band: 0.05, minActionUsd: 25, target: 0.5 }

describe('computeLtv', () => {
  describe('expected behavior', () => {
    it('should compute debt over collateral ratio', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = computeLtv(10_000, 5_000)

      // ASSERT
      expect(result).toBe(0.5)
    })

    it('should return zero when there is no debt', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = computeLtv(10_000, 0)

      // ASSERT
      expect(result).toBe(0)
    })

    it('should return infinity when debt exists without collateral', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = computeLtv(0, 100)

      // ASSERT
      expect(result).toBe(Number.POSITIVE_INFINITY)
    })

    it('should return zero when both are zero', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = computeLtv(0, 0)

      // ASSERT
      expect(result).toBe(0)
    })
  })
})

describe('liquidationHeadroom', () => {
  describe('expected behavior', () => {
    it('should compute the price drop that liquidates the position', () => {
      // ARRANGE
      expect.assertions(1)
      // ltv 0.5, threshold 0.75 → liquidation when price × (0.5/0.75) → -33.3%

      // ACT
      const result = liquidationHeadroom(10_000, 5_000, 0.75)

      // ASSERT
      expect(result).toBeCloseTo(-1 / 3, 2)
    })

    it('should return infinity when there is no debt', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = liquidationHeadroom(10_000, 0, 0.75)

      // ASSERT
      expect(result).toBe(Number.POSITIVE_INFINITY)
    })

    it('should be positive when already past the threshold', () => {
      // ARRANGE
      expect.assertions(1)
      // ltv 0.8, threshold 0.75 → position is liquidatable NOW: headroom positive

      // ACT
      const result = liquidationHeadroom(10_000, 8_000, 0.75)

      // ASSERT
      expect(result).toBeGreaterThan(0)
    })
  })
})

describe('decideKeeperAction', () => {
  describe('expected behavior', () => {
    it('should do nothing when ltv is within the drift band', () => {
      // ARRANGE
      expect.assertions(2)
      const input = { collateralUsd: 10_000, debtUsd: 5_200, liquidationThreshold: 0.75, stableDepositsUsd: 6_000 }

      // ACT
      const result = decideKeeperAction(input, CONFIG)

      // ASSERT
      expect(result.kind).toBe('none')
      expect(result.amountUsd).toBe(0)
    })

    it('should repay down to target when ltv hits the hard trigger', () => {
      // ARRANGE
      expect.assertions(3)
      // ltv 0.62 → repay = 6200 − 0.5×10000 = 1200
      const input = { collateralUsd: 10_000, debtUsd: 6_200, liquidationThreshold: 0.75, stableDepositsUsd: 7_000 }

      // ACT
      const result = decideKeeperAction(input, CONFIG)

      // ASSERT
      expect(result.kind).toBe('repay')
      expect(result.amountUsd).toBeCloseTo(1_200, 6)
      expect(result.ltvAfter).toBeCloseTo(0.5, 6)
    })

    it('should repay on drift above target+band even below the hard trigger', () => {
      // ARRANGE
      expect.assertions(2)
      // ltv 0.57 — above 0.55 band end, below 0.60 action
      const input = { collateralUsd: 10_000, debtUsd: 5_700, liquidationThreshold: 0.75, stableDepositsUsd: 6_000 }

      // ACT
      const result = decideKeeperAction(input, CONFIG)

      // ASSERT
      expect(result.kind).toBe('repay')
      expect(result.amountUsd).toBeCloseTo(700, 6)
    })

    it('should borrow up to target when the position is under-deployed', () => {
      // ARRANGE
      expect.assertions(3)
      // ltv 0.40 < 0.45 → borrow = 0.5×10000 − 4000 = 1000
      const input = { collateralUsd: 10_000, debtUsd: 4_000, liquidationThreshold: 0.75, stableDepositsUsd: 4_500 }

      // ACT
      const result = decideKeeperAction(input, CONFIG)

      // ASSERT
      expect(result.kind).toBe('borrow')
      expect(result.amountUsd).toBeCloseTo(1_000, 6)
      expect(result.ltvAfter).toBe(0.5)
    })

    it('should deploy leverage from scratch on a zero-debt position', () => {
      // ARRANGE
      expect.assertions(2)
      // Fresh member collateral, no debt yet — the inventory deployment path.
      const input = { collateralUsd: 10_000, debtUsd: 0, liquidationThreshold: 0.75, stableDepositsUsd: 0 }

      // ACT
      const result = decideKeeperAction(input, CONFIG)

      // ASSERT
      expect(result.kind).toBe('borrow')
      expect(result.amountUsd).toBeCloseTo(5_000, 6)
    })

    it('should clamp the repay to the available stable liquidity', () => {
      // ARRANGE
      expect.assertions(3)
      // needs 1200 repay but only 500 in the stable leg
      const input = { collateralUsd: 10_000, debtUsd: 6_200, liquidationThreshold: 0.75, stableDepositsUsd: 500 }

      // ACT
      const result = decideKeeperAction(input, CONFIG)

      // ASSERT
      expect(result.kind).toBe('repay')
      expect(result.amountUsd).toBe(500)
      expect(result.ltvAfter).toBeCloseTo((6_200 - 500) / 10_000, 6)
    })

    it('should not act when the drift is below the minimum action size', () => {
      // ARRANGE
      expect.assertions(1)
      // ltv 0.57 on a 100-USD position → overDebt 7 USD, below the 25-USD floor.
      const input = { collateralUsd: 100, debtUsd: 57, liquidationThreshold: 0.75, stableDepositsUsd: 60 }

      // ACT
      const result = decideKeeperAction(input, CONFIG)

      // ASSERT
      expect(result.kind).toBe('none')
    })

    it('should not act on an empty book', () => {
      // ARRANGE
      expect.assertions(1)
      const input = { collateralUsd: 0, debtUsd: 0, liquidationThreshold: 0.75, stableDepositsUsd: 0 }

      // ACT
      const result = decideKeeperAction(input, CONFIG)

      // ASSERT
      expect(result.kind).toBe('none')
    })

    it('should refuse to act when debt exists without collateral', () => {
      // ARRANGE
      expect.assertions(2)
      // Broken invariant — never automate against it, a human must look.
      const input = { collateralUsd: 0, debtUsd: 500, liquidationThreshold: 0.75, stableDepositsUsd: 600 }

      // ACT
      const result = decideKeeperAction(input, CONFIG)

      // ASSERT
      expect(result.kind).toBe('none')
      expect(result.reason).toContain('manual intervention')
    })

    it('should signal when deleverage is needed but liquidity is dust', () => {
      // ARRANGE
      expect.assertions(2)
      const input = { collateralUsd: 10_000, debtUsd: 6_200, liquidationThreshold: 0.75, stableDepositsUsd: 10 }

      // ACT
      const result = decideKeeperAction(input, CONFIG)

      // ASSERT
      expect(result.kind).toBe('none')
      expect(result.reason).toContain('liquidity')
    })
  })
})

describe('harvestableUsd', () => {
  describe('expected behavior', () => {
    it('should harvest only the excess above the safety floor', () => {
      // ARRANGE
      expect.assertions(1)
      // deposits 7000, debt 5000, margin 0.15 → floor 5750 → harvest 1250

      // ACT
      const result = harvestableUsd(7_000, 5_000, 0.15)

      // ASSERT
      expect(result).toBeCloseTo(1_250, 6)
    })

    it('should harvest nothing when deposits are at the floor', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = harvestableUsd(5_750, 5_000, 0.15)

      // ASSERT
      expect(result).toBe(0)
    })

    it('should harvest nothing when deposits are below the floor', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = harvestableUsd(5_000, 5_000, 0.15)

      // ASSERT
      expect(result).toBe(0)
    })
  })
})

describe('backingUsd', () => {
  describe('expected behavior', () => {
    it('should compute collateral minus debt plus stable deposits', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = backingUsd({ collateralUsd: 10_000, debtUsd: 5_000, stableDepositsUsd: 6_000 })

      // ASSERT
      expect(result).toBe(11_000)
    })
  })
})
