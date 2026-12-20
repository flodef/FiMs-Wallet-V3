// Leveraged unwind — pure sizing logic for freeing collateral out of a
// leveraged position to settle queued redeems.
//
// The unwind is PROPORTIONAL: to free a fraction f of the collateral, repay
// the same fraction f of the debt. The position's LTV is unchanged, so the
// withdrawal can never be refused for making the position riskier — even in
// the middle of a drawdown. Funding comes from the shared Kamino stable leg,
// exactly like a deleverage.
//
// The sizing is stable-capped: when the stable share cannot cover the full
// proportional repay, the unwind scales down to what the stables can fund —
// a partial settlement beats a wedged queue.
import type { LeverageStep } from './plan.js'
import type { LendPositionSnapshot } from './positions.js'

export interface UnwindSizing {
  // Fraction of the position unwound, 0-1.
  fraction: number
  // Debt to repay, USD.
  repayUsd: number
  // Collateral freed, collateral-token units.
  collateralUnits: number
  // Why the unwind was scaled down (or null when fully sized).
  cappedBy: 'stable-liquidity' | null
}

export function sizeUnwind({
  collateralUnits,
  position,
  stableUsd,
}: {
  // Collateral units the queue needs (shortfall after the float).
  collateralUnits: number
  position: Pick<LendPositionSnapshot, 'collateralUsd' | 'debtUsd' | 'supplyUnits'>
  // This product's pro-rata share of the shared stable leg, USD.
  stableUsd: number
}): UnwindSizing | null {
  if (!(collateralUnits > 0) || !(position.supplyUnits > 0) || !(position.collateralUsd > 0)) return null

  let fraction = Math.min(1, collateralUnits / position.supplyUnits)
  let repayUsd = fraction * position.debtUsd
  let cappedBy: UnwindSizing['cappedBy'] = null

  // Stable cap: the repay is funded by the stable leg. Leave no buffer for
  // swap slippage here — the repay is ExactIn, so a slight undershoot just
  // means the next pass finishes the job; overshooting the stable share
  // would steal from the other product's redemptions.
  if (repayUsd > stableUsd) {
    if (!(stableUsd > 0)) return null
    const scale = stableUsd / repayUsd
    fraction *= scale
    repayUsd = stableUsd
    cappedBy = 'stable-liquidity'
  }
  if (!(fraction > 0)) return null

  return {
    cappedBy,
    collateralUnits: fraction * position.supplyUnits,
    fraction,
    repayUsd,
  }
}

// Dust rule: a fraction above this rounds to a FULL unwind — repaying 99.5%
// of the debt would leave a position below the vault's minimum borrow, which
// the venue rejects. Better to close the position cleanly: zero debt, all
// collateral back in custody, the loop re-deploys on the next inventory pass
// if backing remains.
export const FULL_UNWIND_FRACTION = 0.995

export function isFullUnwind(fraction: number): boolean {
  return fraction >= FULL_UNWIND_FRACTION
}

// Step sequence for one unwind: withdraw the stable share → swap ExactIn →
// one operate that repays the debt slice AND withdraws the freed collateral
// in the same instruction. The operate deliberately bundles both: after it
// lands, the collateral sits in custody ready for claim settlement.
export function unwindSteps({
  fullUnwind,
  position,
  sizing,
}: {
  fullUnwind: boolean
  position: Pick<LendPositionSnapshot, 'debtUsd'>
  sizing: UnwindSizing
}): LeverageStep[] {
  // Zero-debt position (fully repaid, still holding member backing): no
  // stable leg needed at all — the unwind is a bare collateral withdrawal.
  if (!(sizing.repayUsd > 0)) {
    return sizing.collateralUnits > 0
      ? [
          {
            collateralDeltaUnits: -sizing.collateralUnits,
            label: `withdraw ~${sizing.collateralUnits.toFixed(4)} collateral units — zero-debt position, no repay needed`,
            type: 'lend-operate',
          },
        ]
      : []
  }
  return [
    {
      label: `withdraw ~${sizing.repayUsd.toFixed(2)} USDG from the stable leg for the unwind`,
      type: 'kamino-withdraw',
      usdgUnits: sizing.repayUsd,
    },
    {
      label: 'swap the withdrawn USDG → debt units (ExactIn — undershoot is fine, claims settle on what lands)',
      swapAmountUnits: sizing.repayUsd,
      swapMode: 'ExactIn',
      swapPair: 'usdg-usdc',
      type: 'swap',
    },
    {
      collateralDeltaUnits: -sizing.collateralUnits,
      // Full unwind repays the entire debt — the fractional estimate would
      // strand sub-minimum dust the venue rejects.
      debtDeltaUsd: fullUnwind ? -position.debtUsd : -sizing.repayUsd,
      label: `repay ~${sizing.repayUsd.toFixed(2)} USD of debt and withdraw ~${sizing.collateralUnits.toFixed(4)} collateral units in one operate`,
      type: 'lend-operate',
    },
  ]
}
