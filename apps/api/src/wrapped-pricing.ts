// Shared leg pricing for the wrapped conversion pipeline — used by both the
// live member handler and the queued-redeem keeper settle, which must agree
// exactly on what a product unit is worth.
//
// Two price concepts, distinct for computed-rate products:
//   rateScaled — backing-per-product-unit × 1e9, the conversion rate. For
//     'index' products the operator feed; for 'computed' products (FUSD)
//     the exact live backing composition over the on-chain supply.
//   priceEur — EUR per product unit, ledger valuation + circuit-breaker
//     comparison (the ledger is EUR-denominated, so the breaker must be too).
import type { Address } from '@solana/kit'
import { sql } from 'drizzle-orm'
import type { FimsWrappedProduct, WrappedProductConfig } from './custodial-products.js'
import { PRICE_STALE_MS, type SqlExecutor } from './routes/fims/helpers.js'
import { backingComposition } from './share-rate.js'

export interface WrappedLegPrice {
  priceEur: number
  rateScaled: bigint
}

export type WrappedLegPriceResult = { error: string; ok?: never } | { error?: never; ok: WrappedLegPrice }

async function tokenRow(
  db: SqlExecutor,
  symbol: string,
): Promise<{ updatedAt: Date; value: null | number } | undefined> {
  const result = await db.execute(sql`SELECT value, updated_at AS "updatedAt" FROM tokens WHERE symbol = ${symbol}`)
  const row = result.rows[0] as { updatedAt: string; value: string } | undefined
  if (!row) return undefined
  // Raw SQL bypasses drizzle's column mapping — coerce explicitly.
  return { updatedAt: new Date(row.updatedAt), value: row.value === null ? null : Number(row.value) }
}

function staleOrMissing(symbol: string, row: { updatedAt: Date; value: null | number } | undefined): string | null {
  if (!row?.value || row.value <= 0) return `${symbol} price index is not configured`
  if (Date.now() - row.updatedAt.getTime() > PRICE_STALE_MS)
    return `stale price for ${symbol}: ${row.updatedAt.toISOString()}`
  return null
}

export async function priceWrappedLeg(
  db: SqlExecutor,
  product: FimsWrappedProduct,
  config: WrappedProductConfig,
  custody: Address,
): Promise<WrappedLegPriceResult> {
  if (config.rateSource !== 'computed') {
    const row = await tokenRow(db, config.symbol)
    const error = staleOrMissing(config.symbol, row)
    if (error) return { error }
    const priceEur = row?.value ?? 0
    return { ok: { priceEur, rateScaled: BigInt(Math.round(priceEur * 1e9)) } }
  }

  // Computed rate: exact chain state, always fresh — but the read itself
  // can fail (RPC/Kamino API down), which must fail closed.
  let rateScaled: bigint
  try {
    rateScaled = (await backingComposition(product, config, custody)).rateScaled
  } catch (error) {
    return {
      error: `cannot read the ${config.symbol} backing composition: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (rateScaled <= 0n) return { error: `${config.symbol} backing reads empty while supply exists` }
  // EUR valuation = backing-per-share × the backing token's EUR index. The
  // USDG row carries the same freshness contract as every conversion input.
  const backingRow = await tokenRow(db, 'USDG')
  const error = staleOrMissing('USDG', backingRow)
  if (error) return { error }
  return { ok: { priceEur: (Number(rateScaled) / 1e9) * (backingRow?.value ?? 0), rateScaled } }
}
