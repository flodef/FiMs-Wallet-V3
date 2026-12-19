import { describe, expect, it } from 'vitest'
import { planBorrow, planRepay } from './plan.js'

const BASE_REPAY = {
  custodyDebtTokenUnits: 0,
  debtPriceUsd: 1,
  kaminoUsdgUnits: 2_000,
  repayUsd: 1_000,
  swapBufferBps: 100,
}

const BASE_BORROW = {
  borrowUsd: 1_000,
  currentDebtUnits: 500,
  debtPriceUsd: 1,
  minimumBorrowUnits: 10,
}

describe('planRepay', () => {
  describe('expected behavior', () => {
    it('should plan withdraw + exact-in swap + repay when custody holds no debt token', () => {
      // ARRANGE
      expect.assertions(4)

      // ACT
      const result = planRepay(BASE_REPAY)

      // ASSERT
      expect(result.steps.map((step) => step.type)).toEqual(['kamino-withdraw', 'swap', 'lend-operate'])
      expect(result.steps[1]?.swapMode).toBe('ExactIn')
      expect(result.steps[1]?.swapAmountUnits).toBeCloseTo(1_010, 6)
      expect(result.debtDeltaUsd).toBe(-1_000)
    })

    it('should skip the swap and withdraw when custody already covers the repay', () => {
      // ARRANGE
      expect.assertions(2)
      const input = { ...BASE_REPAY, custodyDebtTokenUnits: 1_500 }

      // ACT
      const result = planRepay(input)

      // ASSERT
      expect(result.steps.map((step) => step.type)).toEqual(['lend-operate'])
      expect(result.debtDeltaUsd).toBe(-1_000)
    })

    it('should only withdraw for the shortfall when custody partially covers the repay', () => {
      // ARRANGE
      expect.assertions(2)
      const input = { ...BASE_REPAY, custodyDebtTokenUnits: 400 }

      // ACT
      const result = planRepay(input)

      // ASSERT
      expect(result.steps).toHaveLength(3)
      expect(result.steps[1]?.swapAmountUnits).toBeCloseTo(606, 6)
    })

    it('should size the withdraw with the slippage buffer', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = planRepay(BASE_REPAY)

      // ASSERT
      // 1000 units shortfall at price 1, buffer 100bps → 1010 USDG
      expect(result.steps[0]?.usdgUnits).toBeCloseTo(1_010, 6)
    })

    it('should clamp the repay to kamino liquidity instead of skipping', () => {
      // ARRANGE
      expect.assertions(2)
      // liquidity 500 → covered repay ≈ 500/1.01 ≈ 495
      const input = { ...BASE_REPAY, kaminoUsdgUnits: 500 }

      // ACT
      const result = planRepay(input)

      // ASSERT
      expect(result.steps).toHaveLength(3)
      expect(result.debtDeltaUsd).toBeCloseTo(-(500 / 1.01), 2)
    })

    it('should skip when liquidity covers nothing', () => {
      // ARRANGE
      expect.assertions(2)
      const input = { ...BASE_REPAY, kaminoUsdgUnits: 0 }

      // ACT
      const result = planRepay(input)

      // ASSERT
      expect(result.steps).toHaveLength(0)
      expect(result.skipReason).toBeDefined()
    })

    it('should skip a zero repay', () => {
      // ARRANGE
      expect.assertions(1)
      const input = { ...BASE_REPAY, repayUsd: 0 }

      // ACT
      const result = planRepay(input)

      // ASSERT
      expect(result.steps).toHaveLength(0)
    })
  })
})

describe('planBorrow', () => {
  describe('expected behavior', () => {
    it('should plan borrow + exact-in swap + deposit in order', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT
      const result = planBorrow(BASE_BORROW)

      // ASSERT
      expect(result.steps.map((step) => step.type)).toEqual(['lend-operate', 'swap', 'kamino-deposit'])
      expect(result.steps[1]?.swapMode).toBe('ExactIn')
      expect(result.debtDeltaUsd).toBe(1_000)
    })

    it('should borrow exactly the decided amount', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = planBorrow(BASE_BORROW)

      // ASSERT
      expect(result.steps[0]?.debtDeltaUsd).toBe(1_000)
    })

    it('should skip when the resulting debt would be below the vault minimum', () => {
      // ARRANGE
      expect.assertions(2)
      // fresh position borrowing 5 USD → debt after 5 < minimum 10
      const input = { ...BASE_BORROW, borrowUsd: 5, currentDebtUnits: 0 }

      // ACT
      const result = planBorrow(input)

      // ASSERT
      expect(result.steps).toHaveLength(0)
      expect(result.skipReason).toContain('minimum')
    })

    it('should skip a zero borrow', () => {
      // ARRANGE
      expect.assertions(1)
      const input = { ...BASE_BORROW, borrowUsd: 0 }

      // ACT
      const result = planBorrow(input)

      // ASSERT
      expect(result.steps).toHaveLength(0)
    })
  })
})
