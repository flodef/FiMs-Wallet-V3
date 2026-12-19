// Pure health and sizing logic for the leveraged loop — no I/O, fully unit
// tested. The keeper is the repeated application of one rule:
//
//   targetDebt = target × collateralUsd
//   delta      = targetDebt − debtUsd     (positive: borrow more, negative: repay)
//
// Borrowing more deploys leverage when collateral inventory grows (member
// deposits) or the collateral price rises; repaying deleverages when the
// price falls or collateral is withdrawn for redemptions. The same equation
// drives both directions — the only difference is the trigger.

export type KeeperActionKind = 'borrow' | 'repay' | 'none'

export interface HealthInput {
  // Collateral value locked in the Jupiter Lend position, USD.
  collateralUsd: number
  // Debt value owed on the position, USD (borrow amount × debt token price).
  debtUsd: number
  // Live liquidation threshold of the vault (0.75 means liquidation at 75%
  // LTV) — read from the position data, never assumed.
  liquidationThreshold: number
  // Stable deposits freely withdrawable (the Kamino USDG leg attributed to
  // this product), USD. Bounds how much debt a repay action can cover.
  stableDepositsUsd: number
}

export interface KeeperDecision {
  kind: KeeperActionKind
  // USD amount of the borrow/repay — 0 for 'none'.
  amountUsd: number
  // LTV before and expected LTV after the action.
  ltvBefore: number
  ltvAfter: number
  reason: string
}

export function computeLtv(collateralUsd: number, debtUsd: number): number {
  if (collateralUsd <= 0) return debtUsd > 0 ? Number.POSITIVE_INFINITY : 0
  return debtUsd / collateralUsd
}

// Distance to liquidation as the collateral price move that would liquidate
// the position with zero intervention — e.g. -0.33 means a 33% price drop.
// Positive when safe. Infinity when there is no debt.
export function liquidationHeadroom(collateralUsd: number, debtUsd: number, liquidationThreshold: number): number {
  const ltv = computeLtv(collateralUsd, debtUsd)
  if (!(ltv > 0)) return Number.POSITIVE_INFINITY
  if (!Number.isFinite(ltv)) return -1
  // ltv scales inverse to price: liquidation when ltv / x = threshold → x = ltv/threshold
  return ltv / liquidationThreshold - 1
}

export interface DecisionConfig {
  target: number
  action: number
  band: number
  minActionUsd: number
}

// Decide whether the keeper acts on a position, and by how much. Pure: the
// same inputs must always yield the same decision — execution-layer concerns
// (vault caps, slippage, liquidity) clamp the amount downstream, they do not
// change the decision logic.
export function decideKeeperAction(input: HealthInput, config: DecisionConfig): KeeperDecision {
  const { collateralUsd, debtUsd, stableDepositsUsd } = input
  const ltvBefore = computeLtv(collateralUsd, debtUsd)

  const none = (reason: string): KeeperDecision => ({
    amountUsd: 0,
    kind: 'none',
    ltvAfter: ltvBefore,
    ltvBefore,
    reason,
  })

  if (collateralUsd <= 0) {
    return none(debtUsd > 0 ? 'debt without collateral — manual intervention required' : 'no position')
  }

  const targetDebt = config.target * collateralUsd
  const delta = targetDebt - debtUsd
  const overDebt = -delta // positive when debt exceeds target

  // Above the hard threshold, or drifted beyond the band: repay down to target.
  const mustDeleverage = ltvBefore >= config.action || ltvBefore > config.target + config.band
  if (mustDeleverage && overDebt > 0) {
    // A repay can only cover what the free stable leg holds — clamp, and the
    // post-action LTV reflects the clamp rather than pretending target hit.
    const repayUsd = Math.min(overDebt, stableDepositsUsd)
    if (repayUsd < config.minActionUsd) {
      if (overDebt >= config.minActionUsd) {
        return none(`deleverage needed but stable liquidity ${stableDepositsUsd.toFixed(2)} is dust`)
      }
      return none('drift below minimum action size')
    }
    const debtAfter = debtUsd - repayUsd
    return {
      amountUsd: repayUsd,
      kind: 'repay',
      ltvAfter: computeLtv(collateralUsd, debtAfter),
      ltvBefore,
      reason:
        ltvBefore >= config.action
          ? `hard trigger: ltv ${(ltvBefore * 100).toFixed(1)}% >= action ${(config.action * 100).toFixed(0)}%`
          : `drift: ltv above target+band`,
    }
  }

  // Below target minus band: leverage up — collateral inventory grew or price
  // rose and the position is under-deployed.
  const mustLeverUp = ltvBefore < config.target - config.band
  if (mustLeverUp && delta > 0) {
    if (delta < config.minActionUsd) return none('under-deployed below minimum action size')
    return {
      amountUsd: delta,
      kind: 'borrow',
      ltvAfter: config.target,
      ltvBefore,
      reason: `under-deployed: ltv ${(ltvBefore * 100).toFixed(1)}% below target-band`,
    }
  }

  return none('within band')
}

// Harvestable protocol revenue: the stable leg is unencumbered (it collateralizes
// nothing), so everything above the safety floor can be swept without touching
// member backing. The floor keeps redemptions able to repay the borrow that
// frees collateral.
export function harvestableUsd(stableDepositsUsd: number, debtUsd: number, margin: number): number {
  const floor = debtUsd * (1 + margin)
  return Math.max(0, stableDepositsUsd - floor)
}

// Net backing of the wrapped supply, USD: what the members' tokens are
// claimants on. Must stay >= supply value — the reconciliation invariant.
export function backingUsd(input: Pick<HealthInput, 'collateralUsd' | 'debtUsd' | 'stableDepositsUsd'>): number {
  return input.collateralUsd - input.debtUsd + input.stableDepositsUsd
}
