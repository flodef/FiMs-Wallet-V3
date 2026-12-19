// cspell:ignore unstub
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type KeeperDeps, keeperShadowPass, planPositionAction } from './keeper.js'
import type { LendPositionSnapshot } from './positions.js'

function position(overrides: Partial<LendPositionSnapshot> = {}): LendPositionSnapshot {
  return {
    collateralUsd: 10_000,
    debtDecimals: 6,
    debtMint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
    debtPriceUsd: 1,
    debtSymbol: 'USDT',
    debtUnits: 5_000,
    debtUsd: 5_000,
    liquidationThreshold: 0.75,
    positionId: 42,
    product: 'fsol',
    supplyUnits: 100,
    vaultId: 1,
    ...overrides,
  }
}

function deps(overrides: Partial<KeeperDeps> = {}): KeeperDeps {
  return {
    custodyDebtBalance: async () => 0,
    kamino: async () => ({ amountUnits: 6_000, reserve: 'reserve' }),
    positions: async () => [position()],
    vaultParams: async () => ({
      borrowableRaw: 1_000_000_000_000n,
      borrowDecimals: 6,
      borrowSymbol: 'USDT',
      collateralFactor: 0.8,
      liquidationThreshold: 0.75,
      minimumBorrowRaw: 10_000_000n, // 10 units at 6 decimals
      supplySymbol: 'JupSOL',
      vaultId: 1,
    }),
    ...overrides,
  }
}

describe('keeperShadowPass', () => {
  beforeEach(() => {
    vi.unstubAllEnvs()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  describe('expected behavior', () => {
    it('should report a planned repay when ltv is at the hard trigger', async () => {
      // ARRANGE
      expect.assertions(3)
      const input = deps({ positions: async () => [position({ debtUnits: 6_200, debtUsd: 6_200 })] })

      // ACT
      const result = await keeperShadowPass('owner', input)

      // ASSERT
      expect(result.outcomes[0]?.decision.kind).toBe('repay')
      expect(result.outcomes[0]?.plan?.steps.map((step) => step.type)).toEqual([
        'kamino-withdraw',
        'swap',
        'lend-operate',
      ])
      expect(result.acted).toBe(1)
    })

    it('should report no plan when the position is within band', async () => {
      // ARRANGE
      expect.assertions(2)
      // ltv exactly 0.5 — dead center
      const input = deps()

      // ACT
      const result = await keeperShadowPass('owner', input)

      // ASSERT
      expect(result.outcomes[0]?.plan).toBeNull()
      expect(result.skipped).toBe(1)
    })

    it('should report a planned borrow when the position is under-deployed', async () => {
      // ARRANGE
      expect.assertions(2)
      // ltv 0.2 — way below target-band
      const input = deps({ positions: async () => [position({ debtUnits: 2_000, debtUsd: 2_000 })] })

      // ACT
      const result = await keeperShadowPass('owner', input)

      // ASSERT
      expect(result.outcomes[0]?.decision.kind).toBe('borrow')
      expect(result.outcomes[0]?.plan?.steps[0]?.type).toBe('lend-operate')
    })

    it('should split the stable pool proportionally to debt across positions', async () => {
      // ARRANGE
      expect.assertions(2)
      // Two positions at hard trigger — each gets its debt share of the pool,
      // so both plans exist but sized to their share.
      const two = [
        position({ debtUnits: 6_000, debtUsd: 6_000, positionId: 1, vaultId: 1 }),
        position({ debtUnits: 6_000, debtUsd: 6_000, positionId: 2, vaultId: 2 }),
      ]
      const input = deps({ kamino: async () => ({ amountUnits: 8_000, reserve: 'r' }), positions: async () => two })

      // ACT
      const result = await keeperShadowPass('owner', input)

      // ASSERT
      expect(result.outcomes).toHaveLength(2)
      expect(result.acted).toBe(2)
    })

    it('should handle an empty book without error', async () => {
      // ARRANGE
      expect.assertions(2)
      const input = deps({ positions: async () => [] })

      // ACT
      const result = await keeperShadowPass('owner', input)

      // ASSERT
      expect(result.outcomes).toHaveLength(0)
      expect(result.acted).toBe(0)
    })

    it('should degrade gracefully when vault params are unavailable', async () => {
      // ARRANGE
      expect.assertions(1)
      const input = deps({
        positions: async () => [position({ debtUnits: 2_000, debtUsd: 2_000 })],
        vaultParams: async () => {
          throw new Error('indexer down')
        },
      })

      // ACT
      const result = await keeperShadowPass('owner', input)

      // ASSERT — minimum falls back to 0, the borrow still plans
      expect(result.outcomes[0]?.decision.kind).toBe('borrow')
    })
  })
})

describe('planPositionAction', () => {
  beforeEach(() => {
    vi.unstubAllEnvs()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  describe('expected behavior', () => {
    it('should return no plan for a within-band position', () => {
      // ARRANGE
      expect.assertions(2)
      const input = position()

      // ACT
      const result = planPositionAction(input, 6_000, { custodyDebtTokenUnits: 0, minimumBorrowUnits: 10 })

      // ASSERT
      expect(result.decision.kind).toBe('none')
      expect(result.plan).toBeNull()
    })

    it('should surface an infeasible repay as none with no plan', () => {
      // ARRANGE
      expect.assertions(2)
      // hard trigger but zero stable liquidity anywhere
      const input = position({ debtUnits: 6_200, debtUsd: 6_200 })

      // ACT
      const result = planPositionAction(input, 0, { custodyDebtTokenUnits: 0, minimumBorrowUnits: 10 })

      // ASSERT — an unactionable repay collapses to none: there is literally
      // nothing to execute. The danger stays visible via the position ltv in
      // the status endpoint, which the watchdog monitors independently.
      expect(result.decision.kind).toBe('none')
      expect(result.plan).toBeNull()
    })
  })
})
