// Queued leveraged-redeem settlement — the keeper-side mirror of
// wrapped-reconcile.ts. A redeem that found no collateral float is parked as
// 'awaiting_liquidity'; this pass frees collateral out of the leveraged
// positions (proportional unwind) and pays the claims it can cover.
//
// Ordering inside one pass is deliberate: settle first from the existing
// float, then unwind for what remains short. The unwind's collateral lands
// in custody when its transaction confirms — claims it frees settle on the
// NEXT pass, not this one. That keeps every settlement funded by collateral
// already verified in custody, never by in-flight hope.
//
// Same concurrency rule as wrapped: the irreversible payout is gated by an
// UPDATE … WHERE state='awaiting_liquidity' that wins exactly once, against
// both overlapping keeper ticks and member retries.
import { address as solAddress } from '@solana/kit'
import { and, eq, inArray } from 'drizzle-orm'
import { custodialAddress } from '../custodial.js'
import { tokens, transactions, wrappedClaims } from '../db/schema.js'
import type { Db } from '../db/service.js'
import { PRICE_STALE_MS } from '../routes/fims/helpers.js'
import { fetchDonationTransaction } from '../solana-rpc.js'
import { formatTokenUnits } from '../solana-util.js'
import { memberLinkedTo } from '../tontine-reconcile.js'
import { LEVERAGED_PRODUCTS, type LeveragedProduct } from './config.js'
import { executeLeveragePlan, leverageExecutionEnabled } from './execute.js'
import { fetchKaminoUsdg, fetchLendPositions, type LendPositionSnapshot } from './positions.js'
import { leveragedCostBasisEur, leveragedProductForMint, redeemSplit } from './redeem-core.js'
import { leveragedCollateralFloat, settleLeveragedRedeem } from './settle.js'
import { isFullUnwind, sizeUnwind, unwindSteps } from './unwind.js'

const TONTINE_RATE = 0.1
const BATCH_LIMIT = 20

export interface LeveragedSettleReport {
  claimsScanned: number
  settled: string[]
  unwindAttempted: string[]
  unwindSkipped: string[]
}

export async function settleQueuedLeveragedRedeems(db: Db): Promise<LeveragedSettleReport> {
  const report: LeveragedSettleReport = { claimsScanned: 0, settled: [], unwindAttempted: [], unwindSkipped: [] }
  const leveragedMints = Object.values(LEVERAGED_PRODUCTS).map((config) => config.mint)
  const claims = await db
    .select()
    .from(wrappedClaims)
    .where(and(eq(wrappedClaims.state, 'awaiting_liquidity'), inArray(wrappedClaims.mint, leveragedMints)))
    .orderBy(wrappedClaims.createdAt)
    .limit(BATCH_LIMIT)
  if (!claims.length) return report
  report.claimsScanned = claims.length

  const custody = `${await custodialAddress()}`
  const owner = custody

  // Group claims by product — FIFO within a product (insertion order is the
  // queue order; the primary key is signature+mint so ties are impossible).
  const byProduct = new Map<LeveragedProduct, typeof claims>()
  for (const claim of claims) {
    const product = leveragedProductForMint(claim.mint)
    if (!product) continue
    byProduct.set(product, [...(byProduct.get(product) ?? []), claim])
  }

  // Shared reads once per pass — the stable leg is mutualized and split
  // pro-rata by debt exactly like the keeper pass does.
  const positions = await fetchLendPositions(owner).catch(() => [] as LendPositionSnapshot[])
  const kamino = await fetchKaminoUsdg(owner).catch(() => {
    throw new Error('kamino unavailable')
  })
  const totalDebtUsd = positions.reduce((sum, position) => sum + position.debtUsd, 0)

  for (const [product, productClaims] of byProduct) {
    let float = await leveragedCollateralFloat(product).catch(() => 0n)
    const position = positions.find((entry) => entry.product === product)

    // --- Phase 1: settle what the float covers, FIFO --------------------
    const stillQueued: typeof productClaims = []
    for (const claim of productClaims) {
      const settledNow = await trySettleClaim(db, claim, product, float, custody)
      if (settledNow) {
        report.settled.push(`${claim.signature}:${claim.mint}`)
        float -= settledNow
      } else {
        stillQueued.push(claim)
      }
    }
    if (!stillQueued.length) continue

    // --- Phase 2: unwind for the remaining shortfall ---------------------
    if (!position || !(position.collateralUsd > 0)) {
      report.unwindSkipped.push(`${product}: no position to unwind`)
      continue
    }
    const shortfallUnits = await remainingShortfall(db, stillQueued, product, float)
    if (!(shortfallUnits > 0)) continue
    const stableShareUsd =
      totalDebtUsd > 0 ? (position.debtUsd / totalDebtUsd) * kamino.amountUnits : kamino.amountUnits
    const sizing = sizeUnwind({ collateralUnits: shortfallUnits, position, stableUsd: stableShareUsd })
    if (!sizing) {
      report.unwindSkipped.push(`${product}: cannot size unwind (stable share ${stableShareUsd.toFixed(2)})`)
      continue
    }
    if (!leverageExecutionEnabled()) {
      report.unwindSkipped.push(`${product}: execution disabled — shadow only`)
      continue
    }
    const steps = unwindSteps({ fullUnwind: isFullUnwind(sizing.fraction), position, sizing })
    try {
      await executeLeveragePlan({ debtDeltaUsd: -sizing.repayUsd, steps }, position, owner)
      report.unwindAttempted.push(`${product}: freed ~${sizing.collateralUnits.toFixed(4)} collateral units`)
    } catch (error) {
      report.unwindSkipped.push(`${product}: ${error instanceof Error ? error.message : 'unwind failed'}`)
    }
  }
  return report
}

// One claim settlement attempt — returns the collateral units paid out when
// it settled (so the caller can decrement the float), null otherwise. All
// retryable checks run before the irreversible payout; the state-predicated
// update wins exactly once.
async function trySettleClaim(
  db: Db,
  claim: { mint: string; signature: string; userId: number | null },
  product: LeveragedProduct,
  float: bigint,
  custody: string,
): Promise<bigint | null> {
  const config = LEVERAGED_PRODUCTS[product]
  try {
    const fetched = await fetchDonationTransaction(claim.signature, custody, 'finalized')
    const delta = fetched?.deltas.find((entry) => entry.mint === claim.mint && entry.payerSourced)
    if (!fetched || !delta) return null
    const member = claim.userId ? [{ id: claim.userId }] : await memberLinkedTo(db, fetched.payer)
    if (!member[0]) {
      // The payer no longer maps to a member — the ledger row can never be
      // written, so this claim would retry forever. Mark it 'abandoned':
      // it stops scanning and stays admin-visible (mirrors wrapped-reconcile).
      await db
        .update(wrappedClaims)
        .set({ state: 'abandoned', updatedAt: new Date() })
        .where(
          and(
            eq(wrappedClaims.signature, claim.signature),
            eq(wrappedClaims.mint, claim.mint),
            eq(wrappedClaims.state, 'awaiting_liquidity'),
          ),
        )
      return null
    }

    // Price and basis at settlement time — the carve tracks the value at the
    // moment the collateral actually leaves, never a stale snapshot.
    const tokenRow = (
      await db
        .select({ updatedAt: tokens.updatedAt, value: tokens.value })
        .from(tokens)
        .where(eq(tokens.symbol, config.symbol))
    )[0]
    const priceEur = tokenRow?.value ?? 0
    if (!(priceEur > 0) || !tokenRow || Date.now() - tokenRow.updatedAt.getTime() > PRICE_STALE_MS) return null
    const ledgerRows = await db
      .select({
        amount: transactions.amount,
        donationAmount: transactions.donationAmount,
        movement: transactions.movement,
        type: transactions.type,
      })
      .from(transactions)
      .where(and(eq(transactions.userId, member[0].id), eq(transactions.token, config.symbol)))
    const split = redeemSplit({
      basisEur: leveragedCostBasisEur(ledgerRows),
      priceEur,
      product,
      productRaw: delta.rawAmount,
      tontineRate: TONTINE_RATE,
    })
    if (split.collateralRaw > float) return null

    // The irreversible gate — wins exactly once per claim.
    const transitioned = await db
      .update(wrappedClaims)
      .set({ state: 'claimed', updatedAt: new Date() })
      .where(
        and(
          eq(wrappedClaims.signature, claim.signature),
          eq(wrappedClaims.mint, claim.mint),
          eq(wrappedClaims.state, 'awaiting_liquidity'),
        ),
      )
      .returning({ mint: wrappedClaims.mint })
    if (!transitioned.length) return null

    const custodialSignature = await settleLeveragedRedeem({
      owner: solAddress(fetched.payer),
      product,
      split,
    })
    const productAmount = Number(delta.rawAmount) / 1e9
    const movement = priceEur * productAmount
    const recorded = await db
      .update(wrappedClaims)
      .set({ custodialSignature, state: 'recorded', updatedAt: new Date() })
      .where(
        and(
          eq(wrappedClaims.signature, claim.signature),
          eq(wrappedClaims.mint, claim.mint),
          eq(wrappedClaims.state, 'claimed'),
        ),
      )
      .returning({ mint: wrappedClaims.mint })
    if (!recorded.length) return null
    const carveAmount = Number(split.carveRaw) / 1e9
    await db.insert(transactions).values({
      address: fetched.payer,
      amount: formatTokenUnits(-split.burnRaw, 9),
      cost: movement,
      date: new Date(),
      donationAmount: carveAmount > 0 ? formatTokenUnits(split.carveRaw, 9) : null,
      donationTarget: carveAmount > 0 ? 'tontine' : null,
      movement: -movement,
      signature: `${claim.signature}:${claim.mint}`,
      token: config.symbol,
      type: 'withdrawal',
      userId: member[0].id,
    })
    return split.collateralRaw
  } catch (error) {
    console.error(`leveraged claim settle ${claim.signature}:${claim.mint} failed`, error)
    return null
  }
}

// Total collateral units the still-queued claims need beyond the float —
// re-priced conservatively at zero carve (the float requirement is an upper
// bound either way: carve only reduces what leaves custody).
async function remainingShortfall(
  db: Db,
  claims: { mint: string; signature: string }[],
  product: LeveragedProduct,
  float: bigint,
): Promise<number> {
  const config = LEVERAGED_PRODUCTS[product]
  let needed = 0
  for (const claim of claims) {
    const row = await db
      .select({ productUnits: wrappedClaims.productUnits })
      .from(wrappedClaims)
      .where(and(eq(wrappedClaims.signature, claim.signature), eq(wrappedClaims.mint, claim.mint)))
      .limit(1)
    const units = Number(row[0]?.productUnits ?? 0)
    needed += units
  }
  // Product units → collateral units 1:1 modulo decimal shift.
  const shift = config.wrappedDecimals - config.collateralDecimals
  const collateralUnits = shift >= 0 ? needed / 10 ** shift : needed * 10 ** -shift
  const floatUnits = Number(float) / 10 ** config.collateralDecimals
  return Math.max(0, collateralUnits - floatUnits)
}
