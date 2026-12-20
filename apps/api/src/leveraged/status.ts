// Leveraged-loop health status — the monitor/watchdog target. Deliberately
// DB-free: every input is read from the indexers or the chain, so the
// 5-minute monitor never wakes Neon. An empty book is healthy (pre-deploy),
// exactly like the strategy monitor treats the missing state account.
import { address, createSolanaRpc } from '@solana/kit'
import { rpcCall, rpcUrl } from '../solana-util.js'
import {
  harvestAddress,
  harvestMargin,
  LEVERAGED_PRODUCTS,
  type LeveragedProduct,
  ltvAction,
  ltvBand,
  ltvTarget,
  minActionUsd,
} from './config.js'
import { backingUsd, computeLtv, decideKeeperAction, harvestableUsd, liquidationHeadroom } from './health.js'
import { fetchKaminoUsdg, fetchLendPositions } from './positions.js'

// USDG is a fiat-backed stable — the indexer does not price the Kamino leg
// and treating it 1:1 with USD is what the Dashboard already does.
const USDG_PRICE_USD = 1

export interface LeveragedPositionRow {
  product: LeveragedProduct
  vaultId: number
  positionId: number
  collateralUsd: number
  debtUsd: number
  ltv: number
  liquidationThreshold: number
  // Collateral price move that would liquidate with zero intervention —
  // negative is safe (-0.33 = survives a 33% drop).
  liquidationHeadroom: number
  // What the keeper would do right now if execution were live.
  decision: { kind: string; amountUsd: number; reason: string }
}

export interface LeveragedStatusReport {
  positions: LeveragedPositionRow[]
  // Aggregate backing invariant across both products: the stable leg is one
  // shared pool, so solvency is checked in aggregate (docs: design §harvest).
  backing: {
    collateralUsd: number
    debtUsd: number
    stableDepositsUsd: number
    backingUsd: number
    supplyUsd: number
    ratio: number
    gap: boolean
    checkEnabled: boolean
    healthy: boolean
  }
  harvestableUsd: number
  // Operator destination of the sweeps — public by design: the harvest
  // history IS this address's incoming USDG transfers, auditable on-chain
  // by anyone, no database needed.
  harvestAddress: string | null
  healthy: boolean
  issues: string[]
}

async function wrappedSupplyUnits(mint: string, decimals: number): Promise<number> {
  const rpc = createSolanaRpc(rpcUrl())
  const { value } = await rpcCall(() => rpc.getTokenSupply(address(mint)).send())
  return Number(value.amount) / 10 ** decimals
}

export async function leveragedStatus(owner: string): Promise<LeveragedStatusReport> {
  const [positions, kamino, supplies] = await Promise.all([
    fetchLendPositions(owner),
    fetchKaminoUsdg(owner),
    Promise.all(
      (Object.entries(LEVERAGED_PRODUCTS) as [LeveragedProduct, (typeof LEVERAGED_PRODUCTS)[LeveragedProduct]][]).map(
        async ([key, config]) => ({
          product: key,
          supplyUnits: await wrappedSupplyUnits(config.mint, config.wrappedDecimals).catch(() => 0),
        }),
      ),
    ),
  ])

  const stableUsd = kamino.amountUnits * USDG_PRICE_USD
  const config = { action: ltvAction(), band: ltvBand(), minActionUsd: minActionUsd(), target: ltvTarget() }

  // The stable pool is shared; attribution per product is proportional to
  // debt — economically correct for the harvest floor, since the floor exists
  // to cover each product's borrow. Documented approximation until the ledger
  // tables land with the DB restoration.
  const totalDebtUsd = positions.reduce((sum, position) => sum + position.debtUsd, 0)

  const rows: LeveragedPositionRow[] = positions.map((position) => {
    const stableShare =
      totalDebtUsd > 0 ? (position.debtUsd / totalDebtUsd) * stableUsd : stableUsd / Math.max(1, positions.length)
    const decision = decideKeeperAction(
      {
        collateralUsd: position.collateralUsd,
        debtUsd: position.debtUsd,
        liquidationThreshold: position.liquidationThreshold,
        stableDepositsUsd: stableShare,
      },
      config,
    )
    return {
      collateralUsd: position.collateralUsd,
      debtUsd: position.debtUsd,
      decision: { amountUsd: decision.amountUsd, kind: decision.kind, reason: decision.reason },
      liquidationHeadroom: liquidationHeadroom(position.collateralUsd, position.debtUsd, position.liquidationThreshold),
      liquidationThreshold: position.liquidationThreshold,
      ltv: computeLtv(position.collateralUsd, position.debtUsd),
      positionId: position.positionId,
      product: position.product,
      vaultId: position.vaultId,
    }
  })

  // Supply valuation: the wrapped token is 1:1 in collateral units, priced at
  // the collateral price implied by the position data — the same proxy rule
  // the price sync already applies (FSOL = JupSOL, FLiP = JLP).
  const totalCollateralUsd = positions.reduce((sum, position) => sum + position.collateralUsd, 0)
  let supplyUsd = 0
  for (const { product, supplyUnits } of supplies) {
    const position = positions.find((row) => row.product === product)
    if (!position || position.supplyUnits <= 0) continue
    const collateralPrice = position.collateralUsd / position.supplyUnits
    supplyUsd += supplyUnits * collateralPrice
  }

  const backing = backingUsd({ collateralUsd: totalCollateralUsd, debtUsd: totalDebtUsd, stableDepositsUsd: stableUsd })
  const issues: string[] = []

  // Positions exist but no debt: healthy (pre-loop). Debt without any stable
  // pool coverage is the dangerous shape.
  if (totalDebtUsd > 0 && stableUsd < totalDebtUsd) {
    issues.push(`stable pool ${stableUsd.toFixed(2)} below debt ${totalDebtUsd.toFixed(2)} — redemptions cannot repay`)
  }
  for (const row of rows) {
    if (row.ltv >= row.liquidationThreshold && row.liquidationThreshold > 0) {
      issues.push(`${row.product} position ${row.positionId} at/past liquidation threshold`)
    }
  }

  // Backing invariant: only meaningful once supply exists, and only enforced
  // once the legacy backing has been migrated into the loop — the existing
  // FSOL/FLiP supply predates the loop and is backed by the legacy treasury
  // arrangement. FIMS_LEVERAGE_BACKING_CHECK=1 turns enforcement on (the
  // migration-complete flag): before that, a backing gap is a warning that
  // does not flip health. The supply is priced off the positions themselves,
  // so the check is price-neutral — what it catches is liquidation losses and
  // negative spread, exactly the real risks.
  const backingCheck = process.env['FIMS_LEVERAGE_BACKING_CHECK'] === '1'
  const hasSupply = supplyUsd > 0
  const ratio = hasSupply ? backing / supplyUsd : Number.POSITIVE_INFINITY
  const backingGap = hasSupply && backing < supplyUsd
  if (backingGap && backingCheck) {
    issues.push(`backing ${backing.toFixed(2)} below supply value ${supplyUsd.toFixed(2)}`)
  }

  return {
    backing: {
      backingUsd: backing,
      checkEnabled: backingCheck,
      collateralUsd: totalCollateralUsd,
      debtUsd: totalDebtUsd,
      gap: backingGap,
      healthy: !backingGap || !backingCheck,
      ratio,
      stableDepositsUsd: stableUsd,
      supplyUsd,
    },
    harvestAddress: harvestAddress(),
    harvestableUsd: harvestableUsd(stableUsd, totalDebtUsd, harvestMargin()),
    healthy: issues.length === 0,
    issues,
    positions: rows,
  }
}
