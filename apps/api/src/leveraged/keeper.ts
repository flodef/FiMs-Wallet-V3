// Keeper pass orchestration for the leveraged loop — decide per position,
// plan the execution, and (in shadow mode) report without executing.
//
// Shadow mode is the deliberate first deployment shape: the pass exercises
// every read path and the full decision/planning logic in production, and the
// monitor watches its output — with zero execution risk. Activation is the
// deliberate step of wiring the executor, not a config flag flip on untested
// machinery.
import { harvestAddress, harvestMargin, ltvAction, ltvBand, ltvTarget, minActionUsd } from './config.js'
import { type ExecutionReport, executeLeveragePlan, leverageExecutionEnabled } from './execute.js'
import { executeHarvestSweep, planHarvestSweep } from './harvest.js'
import { decideKeeperAction } from './health.js'
import { type LeverageExecutionPlan, planBorrow, planRepay } from './plan.js'
import type { fetchKaminoUsdg, fetchLendPositions, LendPositionSnapshot } from './positions.js'
import type { fetchVaultParams } from './vaults.js'

const SWAP_BUFFER_BPS = 100

export interface PositionPassOutcome {
  vaultId: number
  positionId: number
  product: string
  decision: { kind: string; amountUsd: number; reason: string }
  plan: LeverageExecutionPlan | null
  execution: ExecutionReport | null
}

export interface HarvestPassOutcome {
  sweepUsd: number
  configured: boolean
  skipped: string | null
  execution: { transferSignature: string; withdrawSignature: string } | { error: string } | null
}

export interface KeeperPassReport {
  outcomes: PositionPassOutcome[]
  acted: number
  skipped: number
  executionEnabled: boolean
  harvest: HarvestPassOutcome
}

export interface PositionExtras {
  // Custody balance of the debt token (USDT), units — repays consume it
  // before swapping.
  custodyDebtTokenUnits: number
  // Vault minimum non-zero debt, units.
  minimumBorrowUnits: number
}

// Pure composition: one position → decision → plan. Injectable inputs make
// the whole chain unit-testable without network.
export function planPositionAction(
  position: Pick<
    LendPositionSnapshot,
    'collateralUsd' | 'debtUsd' | 'debtUnits' | 'liquidationThreshold' | 'debtPriceUsd'
  >,
  stableShareUsd: number,
  extras: PositionExtras,
): { decision: ReturnType<typeof decideKeeperAction>; plan: LeverageExecutionPlan | null } {
  const config = { action: ltvAction(), band: ltvBand(), minActionUsd: minActionUsd(), target: ltvTarget() }
  const decision = decideKeeperAction(
    {
      collateralUsd: position.collateralUsd,
      debtUsd: position.debtUsd,
      liquidationThreshold: position.liquidationThreshold,
      stableDepositsUsd: stableShareUsd,
    },
    config,
  )

  if (decision.kind === 'repay') {
    const plan = planRepay({
      custodyDebtTokenUnits: extras.custodyDebtTokenUnits,
      debtPriceUsd: position.debtPriceUsd ?? 1,
      kaminoUsdgUnits: stableShareUsd,
      repayUsd: decision.amountUsd,
      swapBufferBps: SWAP_BUFFER_BPS,
    })
    return { decision, plan: plan.steps.length > 0 ? plan : null }
  }

  if (decision.kind === 'borrow') {
    const plan = planBorrow({
      borrowUsd: decision.amountUsd,
      currentDebtUnits: position.debtUnits,
      debtPriceUsd: position.debtPriceUsd ?? 1,
      minimumBorrowUnits: extras.minimumBorrowUnits,
    })
    return { decision, plan: plan.steps.length > 0 ? plan : null }
  }

  return { decision, plan: null }
}

export interface KeeperDeps {
  positions: typeof fetchLendPositions
  kamino: typeof fetchKaminoUsdg
  vaultParams: typeof fetchVaultParams
  // Custody balance of the debt token (USDC) — injectable because reading it is an RPC
  // concern the orchestrator should not own.
  custodyDebtBalance: (mint: string) => Promise<number>
}

// One full shadow pass: read everything, decide and plan per position. No
// execution — the report is the deliverable.
export async function keeperPass(owner: string, deps: KeeperDeps): Promise<KeeperPassReport> {
  const [positions, kamino] = await Promise.all([deps.positions(owner), deps.kamino(owner)])
  const stableUsd = kamino.amountUnits
  const totalDebtUsd = positions.reduce((sum, position) => sum + position.debtUsd, 0)

  const outcomes: PositionPassOutcome[] = []
  for (const position of positions) {
    const stableShare =
      totalDebtUsd > 0 ? (position.debtUsd / totalDebtUsd) * stableUsd : stableUsd / Math.max(1, positions.length)
    const [vaultParams, custodyDebtTokenUnits] = await Promise.all([
      deps.vaultParams(position.vaultId).catch(() => null),
      deps.custodyDebtBalance(position.debtMint).catch(() => 0),
    ])
    const minimumBorrowUnits = vaultParams ? Number(vaultParams.minimumBorrowRaw) / 10 ** vaultParams.borrowDecimals : 0

    const { decision, plan } = planPositionAction(position, stableShare, {
      custodyDebtTokenUnits,
      minimumBorrowUnits,
    })

    // Shadow by default: the plan is computed and reported but nothing is
    // built or signed. With FIMS_LEVERAGE_EXECUTE=1 the plan executes step by
    // step — a failure is contained to this position and the pass continues.
    let execution: ExecutionReport | null = null
    if (plan && leverageExecutionEnabled()) {
      try {
        execution = await executeLeveragePlan(plan, position, owner)
      } catch (error) {
        execution = {
          completed: false,
          results: [
            {
              error: error instanceof Error ? error.message : 'execution failed',
              signature: null,
              step: plan.steps[0] ?? { label: 'unknown', type: 'lend-operate' },
            },
          ],
        }
      }
    }

    outcomes.push({
      decision: { amountUsd: decision.amountUsd, kind: decision.kind, reason: decision.reason },
      execution,
      plan,
      positionId: position.positionId,
      product: position.product,
      vaultId: position.vaultId,
    })
  }

  // Harvest sweep — protocol revenue above the safety floor. Skipped when
  // any position acted this pass: the reads behind the sizing predate those
  // executions and the next pass re-evaluates from fresh state anyway.
  const harvest = await harvestPass(owner, positions, stableUsd, outcomes)

  return {
    acted: outcomes.filter((outcome) => outcome.plan !== null).length,
    executionEnabled: leverageExecutionEnabled(),
    harvest,
    outcomes,
    skipped: outcomes.filter((outcome) => outcome.plan === null).length,
  }
}

// One harvest evaluation over the whole stable leg — deliberately total, not
// per position: the leg is shared inventory and the floor is total debt.
async function harvestPass(
  owner: string,
  positions: LendPositionSnapshot[],
  stableUsd: number,
  outcomes: PositionPassOutcome[],
): Promise<HarvestPassOutcome> {
  const totalDebtUsd = positions.reduce((sum, position) => sum + position.debtUsd, 0)
  const sweepUsd = planHarvestSweep({
    margin: harvestMargin(),
    minActionUsd: minActionUsd(),
    stableDepositsUsd: stableUsd,
    totalDebtUsd,
  })
  const configured = harvestAddress() != null
  const base = { configured, execution: null, sweepUsd }

  if (!(sweepUsd > 0)) return { ...base, skipped: 'nothing above the floor' }
  if (!configured) return { ...base, skipped: 'FIMS_HARVEST_ADDRESS not configured — report-only' }
  if (outcomes.some((outcome) => outcome.execution)) {
    return { ...base, skipped: 'position actions executed this pass — stale reads' }
  }
  if (!leverageExecutionEnabled()) return { ...base, skipped: 'shadow mode' }

  try {
    const execution = await executeHarvestSweep(owner, sweepUsd)
    return { ...base, execution, skipped: null }
  } catch (error) {
    return { ...base, execution: { error: error instanceof Error ? error.message : 'harvest failed' }, skipped: null }
  }
}
