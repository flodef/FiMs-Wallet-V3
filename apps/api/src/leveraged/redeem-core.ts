// Leveraged redeem — pure core. The member sends FSOL/FLiP back to custody;
// the system burns them and delivers the underlying collateral (JLP/JupSOL)
// 1:1 in units of underlying, minus the tontine carve on the realized gain.
//
// Two deliberate differences with the EURF/USDF wrapped pipeline:
//   1. The conversion ratio is FIXED 1:1 — no price oracle in the loop, no
//      conversion circuit breakers, no conversion fee. The tokens ARE the
//      collateral claim, so there is no NAV-lag arbitrage to defend against.
//   2. The tontine carve is enforced IN CUSTODY at settlement: the server
//      computes the member's exact cost basis from the ledger, deducts the
//      carve in product units and routes it to the tontine wallet in the
//      same settlement transaction. Client-side honesty is not required —
//      there is no way to redeem around it.
import { LEVERAGED_PRODUCTS, type LeveragedProduct } from './config.js'

export function leveragedProductForMint(mint: string): LeveragedProduct | null {
  for (const [product, config] of Object.entries(LEVERAGED_PRODUCTS) as [
    LeveragedProduct,
    (typeof LEVERAGED_PRODUCTS)[LeveragedProduct],
  ][]) {
    if (config.mint === mint) return product
  }
  return null
}

// 1:1 in UNITS OF UNDERLYING: 1 FSOL claims 1 JupSOL, 1 FLiP claims 1 JLP.
// Raw amounts differ when decimals differ — FLiP carries 9 decimals against
// JLP's 6, so 1 FLiP (1e9 raw) redeems 1 JLP (1e6 raw).
export function collateralRawForProductRaw(product: LeveragedProduct, productRaw: bigint): bigint {
  const config = LEVERAGED_PRODUCTS[product]
  const shift = config.wrappedDecimals - config.collateralDecimals
  return shift >= 0 ? productRaw / 10n ** BigInt(shift) : productRaw * 10n ** BigInt(-shift)
}

export function productRawForCollateralRaw(product: LeveragedProduct, collateralRaw: bigint): bigint {
  const config = LEVERAGED_PRODUCTS[product]
  const shift = config.wrappedDecimals - config.collateralDecimals
  return shift >= 0 ? collateralRaw * 10n ** BigInt(shift) : collateralRaw / 10n ** BigInt(-shift)
}

// Tontine carve in product units — the same math the client applies to
// every outgoing operation (computeFimsRealizedCarve): rate × the gain
// share of the position, in kind, deducted from the redeemed amount. A null
// basis is treated as 0 — the whole value counts as gain, so cost cannot be
// hidden. A redeem at or under cost carves 0 with no carry-forward.
export function leveragedCarveRaw({
  basisEur,
  priceEur,
  productRaw,
  tontineRate,
}: {
  basisEur: null | number
  priceEur: number
  productRaw: bigint
  tontineRate: number
}): bigint {
  if (productRaw <= 0n || !(priceEur > 0) || !(tontineRate > 0)) return 0n
  const gainShare = Math.max(0, (priceEur - (basisEur ?? 0)) / priceEur)
  const scaled = BigInt(Math.floor(tontineRate * gainShare * 1e9))
  const carve = (productRaw * scaled) / 1_000_000_000n
  return carve > productRaw ? productRaw : carve
}

export interface LeveragedLedgerRow {
  amount: number | string | null
  donationAmount?: number | string | null
  movement: number | string | null
  type?: string | null
}

// Cost basis in EUR per unit for one token, aggregated from the member's
// ledger rows with the SAME rules as the client (aggregateFimsLedgerFlows):
// gifts never count as buys, donation_amount rides on top of outflows. The
// basis is the average BUY price — movements are EUR values at the row's own
// rate, so this is exact for protocol tokens.
const LEDGER_GIFT_TYPES = new Set(['donation', 'payment', 'tontine'])

export function leveragedCostBasisEur(rows: LeveragedLedgerRow[]): null | number {
  let boughtQty = 0
  let boughtEur = 0
  for (const row of rows) {
    const amount = Number(row.amount)
    if (!Number.isFinite(amount) || amount === 0) continue
    if (amount > 0 && !LEDGER_GIFT_TYPES.has(row.type ?? '')) {
      boughtQty += amount
      boughtEur += Math.abs(Number(row.movement) || 0)
    }
  }
  return boughtQty > 0 ? boughtEur / boughtQty : null
}

// Settlement split for a redeem of `productRaw` units: carve goes to the
// tontine in product units, the remainder is burned, and the collateral
// delivered is 1:1 on the BURNED units — the carve stays inside the system
// as tontine-owned claims, so the backing invariant stays exact at all times.
export interface RedeemSplit {
  burnRaw: bigint
  carveRaw: bigint
  collateralRaw: bigint
}

export function redeemSplit({
  basisEur,
  priceEur,
  product,
  productRaw,
  tontineRate,
}: {
  basisEur: null | number
  priceEur: number
  product: LeveragedProduct
  productRaw: bigint
  tontineRate: number
}): RedeemSplit {
  const carveRaw = leveragedCarveRaw({ basisEur, priceEur, productRaw, tontineRate })
  const burnRaw = productRaw - carveRaw
  return { burnRaw, carveRaw, collateralRaw: collateralRawForProductRaw(product, burnRaw) }
}

// Liquidity decision: the collateral float in custody either covers the
// settlement or the claim queues. There is no partial settlement — a member
// waiting on half their collateral is worse than a clean queue position.
export function redeemLiquidityDecision(collateralRaw: bigint, floatRaw: bigint): 'settle' | 'queue' {
  return collateralRaw <= floatRaw ? 'settle' : 'queue'
}
