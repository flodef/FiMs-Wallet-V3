// Pure execution planning for the leveraged keeper — no I/O, fully unit
// tested. Turns a keeper decision (health.ts) into an ordered list of
// executable steps.
//
// The loop is not atomic across its steps — borrow → swap → deposit and
// withdraw → swap → repay are separate transactions, possibly across separate
// passes. That is safe by construction: every intermediate state sits in
// custody and merely represents undeployed or unrepaid capital, never a loss
// vector. What matters is that the steps execute IN ORDER and each is sized
// from the state at build time.
//
// Ported concepts from the Dashboard planner (rebalance/plan.ts): the repay
// path sizes its Kamino withdraw from the debt-token amount the repay needs,
// and swaps exact-out so dust does not strand in the loop.

export type LeverageStepType = 'lend-operate' | 'swap' | 'kamino-deposit' | 'kamino-withdraw'

export interface LeverageStep {
  type: LeverageStepType
  // Human/monitor-readable description of what this step does and why.
  label: string
  // lend-operate: signed debt delta in USD (positive = borrow, negative = repay).
  debtDeltaUsd?: number
  // lend-operate: signed collateral delta in collateral units (positive = deposit).
  collateralDeltaUnits?: number
  // swap: pair direction and the exact-out (repay path) or exact-in (borrow
  // path) amount in token units.
  swapPair?: 'usdt-usdg' | 'usdg-usdt'
  swapMode?: 'ExactIn' | 'ExactOut'
  swapAmountUnits?: number
  // kamino: amount in USDG units.
  usdgUnits?: number
}

export interface LeverageExecutionPlan {
  steps: LeverageStep[]
  // Total debt change the plan achieves, signed USD — informational.
  debtDeltaUsd: number
  // Why nothing is planned — set only when steps is empty.
  skipReason?: string
}

export interface RepayPlanInput {
  // USD of debt to repay (positive), already clamped to stable liquidity by
  // the health decision.
  repayUsd: number
  debtPriceUsd: number
  // USDT already sitting in custody — repays consume it before any swap.
  custodyDebtTokenUnits: number
  // USDG liquidity available in the Kamino leg, units.
  kaminoUsdgUnits: number
  // Slippage buffer applied when sizing the withdraw — the exact-out quote
  // moves between plan and execution.
  swapBufferBps: number
}

// The repay path: withdraw → swap exact-out → repay. Pure sizing — the
// executor re-quotes at build time and clamps the operate amount to the
// actual balance, so an imperfect plan degrades into a smaller repay, never
// into a failed or oversized one.
export function planRepay(input: RepayPlanInput): LeverageExecutionPlan {
  const { repayUsd, debtPriceUsd, custodyDebtTokenUnits, kaminoUsdgUnits, swapBufferBps } = input
  if (!(repayUsd > 0)) return { debtDeltaUsd: 0, skipReason: 'nothing to repay', steps: [] }
  if (!(debtPriceUsd > 0)) return { debtDeltaUsd: 0, skipReason: 'debt price unavailable', steps: [] }

  const repayUnits = repayUsd / debtPriceUsd
  const shortfallUnits = Math.max(0, repayUnits - custodyDebtTokenUnits)

  const steps: LeverageStep[] = []

  let effectiveRepayUsd = repayUsd
  if (shortfallUnits > 0) {
    // ExactIn only, never ExactOut: the withdraw is sized at the shortfall
    // value plus buffer and the swap converts ALL of it. Whatever comes out
    // plus whatever custody already holds bounds the repay — the operate step
    // clamps to the actual balance at build time, so undershoot degrades into
    // a smaller repay that the next pass completes. Liquidity check: a
    // partial repay beats no repay in a deleverage, so the amount clamps down
    // to what the stable leg can actually cover rather than skipping.
    const coveredUnits = kaminoUsdgUnits / (1 + swapBufferBps / 10_000) / debtPriceUsd
    const effectiveShortfall = Math.min(shortfallUnits, coveredUnits)
    if (!(effectiveShortfall > 0)) {
      return {
        debtDeltaUsd: 0,
        skipReason: `kamino liquidity ${kaminoUsdgUnits.toFixed(2)} covers no repay`,
        steps: [],
      }
    }
    effectiveRepayUsd = (effectiveShortfall + custodyDebtTokenUnits) * debtPriceUsd
    const withdrawUsd = effectiveShortfall * debtPriceUsd * (1 + swapBufferBps / 10_000)
    steps.push({
      label: `withdraw ~${withdrawUsd.toFixed(2)} USDG from the stable leg`,
      type: 'kamino-withdraw',
      usdgUnits: withdrawUsd,
    })
    steps.push({
      label: 'swap all the withdrawn USDG → debt units (ExactIn — undershoot is fine, the next pass completes)',
      swapAmountUnits: withdrawUsd,
      swapMode: 'ExactIn',
      swapPair: 'usdg-usdt',
      type: 'swap',
    })
  }

  steps.push({
    debtDeltaUsd: -effectiveRepayUsd,
    label: `repay up to ${effectiveRepayUsd.toFixed(2)} USD of debt (clamped to the actual balance at build)`,
    type: 'lend-operate',
  })

  return { debtDeltaUsd: -effectiveRepayUsd, steps }
}

export interface BorrowPlanInput {
  // USD of additional debt to take (positive), from the health decision.
  borrowUsd: number
  debtPriceUsd: number
  // Vault minimum non-zero debt in debt units — a borrow that would leave
  // the position below it is invalid on-chain.
  minimumBorrowUnits: number
  // Current debt in units — zero when the position is fresh.
  currentDebtUnits: number
}

// The borrow path: borrow → swap exact-in → deposit. Simple by construction —
// everything borrowed is converted and deployed, nothing is sized against
// future prices.
export function planBorrow(input: BorrowPlanInput): LeverageExecutionPlan {
  const { borrowUsd, debtPriceUsd, minimumBorrowUnits, currentDebtUnits } = input
  if (!(borrowUsd > 0)) return { debtDeltaUsd: 0, skipReason: 'nothing to borrow', steps: [] }
  if (!(debtPriceUsd > 0)) return { debtDeltaUsd: 0, skipReason: 'debt price unavailable', steps: [] }

  const borrowUnits = borrowUsd / debtPriceUsd
  const debtAfter = currentDebtUnits + borrowUnits
  if (debtAfter < minimumBorrowUnits) {
    return {
      debtDeltaUsd: 0,
      skipReason: `debt after borrow ${debtAfter.toFixed(2)} below vault minimum ${minimumBorrowUnits}`,
      steps: [],
    }
  }

  return {
    debtDeltaUsd: borrowUsd,
    steps: [
      {
        debtDeltaUsd: borrowUsd,
        label: `borrow ${borrowUsd.toFixed(2)} USD`,
        type: 'lend-operate',
      },
      {
        label: 'swap all borrowed units → USDG',
        swapAmountUnits: borrowUnits,
        swapMode: 'ExactIn',
        swapPair: 'usdt-usdg',
        type: 'swap',
      },
      {
        label: 'deposit the USDG into the stable leg',
        type: 'kamino-deposit',
        // Exact amount is only known post-swap — the executor deposits the
        // full custody USDG balance, so this is informational.
        usdgUnits: 0,
      },
    ],
  }
}
