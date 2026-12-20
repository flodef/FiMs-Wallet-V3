import { eq } from 'drizzle-orm'
import { tokens } from './db/schema.js'
import type { Db } from './db/service.js'

// Live token valuations in `tokens.value` — deliberately separate from
// price-sync.ts, which owns the `prices` HISTORY. This mirrors the Sheet's
// price logic with Jupiter as the market source:
//   EUR/USD = Jupiter usdPrice of EURC
//   token EUR = Jupiter usdPrice / usdPerEur
//   EURC = 1 exactly
//   FSOL = JUPSOL's price, FLiP = JLP's price (the Sheet's proxy rule)
//   FUSD = computed backing-per-share (USDG) × USDG's EUR price — the share
//     token has no market; its value IS the backing composition
// FiMs has no market price: its NAV still comes from the main Sheet — the
// last remaining Sheet dependency. If that read fails, every other token
// still updates and FiMs keeps its previous value.

const SHEET_REFERER = 'https://www.fims.fi'
const JUPSOL_MINT = 'jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v'
const JLP_MINT = '27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4'
const EURC_MINT = 'HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr'

export const TOKEN_PRICE_SYNC_INTERVAL_MS = 5 * 60 * 1000
export const TOKEN_PRICE_LIQUIDITY_FLOOR_USD = 10_000
const CIRCUIT_BREAKER_MS = 24 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const STABLE_BREAKER_RATIO = 0.03
const BREAKER_RATIO = 0.25
const USD_STABLE_SYMBOLS = new Set(['PYUSD', 'USDC', 'USDS', 'USDG', 'USDT'])

let lastAttemptAt = 0

export interface JupiterPriceEntry {
  blockId?: number
  createdAt?: string
  decimals?: number
  liquidity?: number
  priceChange24h?: number
  usdPrice?: number
}

export type JupiterPricePayload = Record<string, JupiterPriceEntry | undefined>

export type TokenPriceRow = typeof tokens.$inferSelect

export interface TokenPriceUpdate {
  duration: number
  inceptionRatio: null | number
  symbol: string
  updatedAt: Date
  value: number
  yearlyYield: number
}

export interface TokenPriceComputation {
  aborted: boolean
  skipped: string[]
  updates: TokenPriceUpdate[]
}

const usdPrice = (entry: JupiterPriceEntry | undefined): null | number => {
  const price = entry?.usdPrice
  return typeof price === 'number' && Number.isFinite(price) && price > 0 ? price : null
}

// Pure pricing/update math, unit-tested without network or database. Jupiter
// omits mints it cannot price; every skip keeps the previous database value.
export function computeTokenPriceUpdates({
  fusdBackingPerShare = null,
  jupiter,
  now,
  rows,
  sheetFimsValue,
}: {
  fusdBackingPerShare?: null | number
  jupiter: JupiterPricePayload
  now: Date
  rows: TokenPriceRow[]
  sheetFimsValue: null | number
}): TokenPriceComputation {
  const eurcUsd = usdPrice(jupiter[EURC_MINT])
  if (eurcUsd === null) {
    return { aborted: true, skipped: ['EURC price missing — run aborted'], updates: [] }
  }
  const updates: TokenPriceUpdate[] = []
  const skipped: string[] = []

  for (const row of rows) {
    let valueEur: null | number = null
    let liquidity: number | null = null
    let source = 'jupiter'

    if (row.symbol === 'FiMs') {
      source = 'sheet-nav'
      valueEur = sheetFimsValue !== null && sheetFimsValue > 0 ? sheetFimsValue : null
      if (valueEur === null) skipped.push('FiMs: Sheet NAV unavailable')
    } else if (row.symbol === 'FUSD') {
      // The share token's EUR value is backing-per-share (USDG terms, exact
      // chain read) times the backing token's market price. No liquidity
      // floor: the share is not market-traded, its depth IS the backing.
      source = 'backing-rate'
      const usdgUsd = usdPrice(jupiter['2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH'])
      if (fusdBackingPerShare !== null && fusdBackingPerShare > 0 && usdgUsd !== null) {
        valueEur = (fusdBackingPerShare * usdgUsd) / eurcUsd
      }
      if (valueEur === null) skipped.push('FUSD: backing rate or USDG price unavailable')
    } else if (row.symbol === 'EURC') {
      valueEur = 1
      liquidity = jupiter[EURC_MINT]?.liquidity ?? null
    } else {
      const proxyMint = row.symbol === 'FSOL' ? JUPSOL_MINT : row.symbol === 'FLiP' ? JLP_MINT : null
      const mint = proxyMint ?? row.address
      const entry = mint ? jupiter[mint] : undefined
      const priceUsd = usdPrice(entry)
      liquidity = entry?.liquidity ?? null
      if (priceUsd !== null) valueEur = priceUsd / eurcUsd
      if (valueEur === null) skipped.push(`${row.symbol}: Jupiter price missing`)
    }

    if (valueEur === null || !Number.isFinite(valueEur) || valueEur <= 0) continue
    if (source !== 'sheet-nav' && source !== 'backing-rate' && (liquidity ?? 0) < TOKEN_PRICE_LIQUIDITY_FLOOR_USD) {
      skipped.push(`${row.symbol}: liquidity below $${TOKEN_PRICE_LIQUIDITY_FLOOR_USD}`)
      continue
    }

    const previous = row.value
    if (previous !== null && previous > 0 && now.getTime() - row.updatedAt.getTime() < CIRCUIT_BREAKER_MS) {
      const move = Math.abs(valueEur / previous - 1)
      const limit = USD_STABLE_SYMBOLS.has(row.symbol) ? STABLE_BREAKER_RATIO : BREAKER_RATIO
      if (move > limit) {
        skipped.push(`${row.symbol}: circuit breaker ${(move * 100).toFixed(1)}%`)
        continue
      }
    }

    // Sheet columns E/F/H: inceptionDate is the old updated_at shifted back by
    // the old duration; duration then grows by the time since that fixed date.
    const inceptionMs = row.updatedAt.getTime() - (row.duration ?? 0) * DAY_MS
    const duration = Math.max(0, (now.getTime() - inceptionMs) / DAY_MS)
    const inceptionRatio = row.inceptionPrice ? valueEur / row.inceptionPrice - 1 : null
    const yearlyYield = inceptionRatio !== null && duration > 0 ? (inceptionRatio / duration) * 365.25 : 0
    updates.push({ duration, inceptionRatio, symbol: row.symbol, updatedAt: now, value: valueEur, yearlyYield })
  }
  return { aborted: false, skipped, updates }
}

async function fetchJupiterPrices(ids: string[]): Promise<JupiterPricePayload> {
  const url = `https://lite-api.jup.ag/price/v3?ids=${encodeURIComponent(ids.join(','))}`
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`Jupiter price API HTTP ${res.status}`)
  return (await res.json()) as JupiterPricePayload
}

// FiMs NAV (column D of the main Sheet Tokens tab) — the one value no market
// can provide. Kept isolated so a Sheets outage never blocks market prices.
async function fetchSheetFimsValue(): Promise<null | number> {
  const id = process.env['GOOGLE_SPREADSHEET_ID']
  const key = process.env['GOOGLE_API_KEY']
  if (!id || !key) return null
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${encodeURIComponent('Tokens!A1:D40')}?valueRenderOption=UNFORMATTED_VALUE&key=${key}`
  const res = await fetch(url, { headers: { Referer: SHEET_REFERER }, signal: AbortSignal.timeout(15_000) })
  if (!res.ok) return null
  const data = (await res.json()) as { values?: unknown[][] }
  const row = (data.values ?? []).find((cells) => String(cells[0] ?? '').trim() === 'FiMs')
  const value = Number(row?.[3])
  return Number.isFinite(value) && value > 0 ? value : null
}

// Live FUSD backing-per-share in USDG terms — null when the product is not
// configured or the read fails, in which case FUSD simply keeps its previous
// value like every other unpriced token.
async function fetchFusdBackingPerShare(): Promise<null | number> {
  try {
    const { custodialAddress, wrappedProductConfig } = await import('./custodial.js')
    const { backingComposition } = await import('./share-rate.js')
    const config = wrappedProductConfig('fims-usd')
    if (!config) return null
    const composition = await backingComposition('fims-usd', config, await custodialAddress())
    return Number(composition.rateScaled) / 1e9
  } catch {
    return null
  }
}

export async function syncTokenPrices(
  db: Db,
  now = new Date(),
  fetchJupiter: (ids: string[]) => Promise<JupiterPricePayload> = fetchJupiterPrices,
  fetchFimsValue: () => Promise<null | number> = fetchSheetFimsValue,
  fetchBackingRate: () => Promise<null | number> = fetchFusdBackingPerShare,
): Promise<{ skipped: string[]; updated: number }> {
  if (now.getTime() - lastAttemptAt < TOKEN_PRICE_SYNC_INTERVAL_MS) return { skipped: ['throttled'], updated: 0 }
  lastAttemptAt = now.getTime()

  const rows = await db.select().from(tokens)
  const ids = new Set<string>([JUPSOL_MINT, JLP_MINT])
  for (const row of rows) {
    if (row.address) ids.add(row.address)
  }
  const jupiter = await fetchJupiter([...ids])
  // Sheet failure is non-fatal by design: FiMs simply keeps its old value.
  const sheetFimsValue = await fetchFimsValue().catch(() => null)
  // The backing read is chain+API work — only worth it when a FUSD row
  // actually exists in the tokens table.
  const fusdBackingPerShare = rows.some((row) => row.symbol === 'FUSD') ? await fetchBackingRate() : null
  const computation = computeTokenPriceUpdates({ fusdBackingPerShare, jupiter, now, rows, sheetFimsValue })
  if (computation.aborted) return { skipped: computation.skipped, updated: 0 }

  for (const update of computation.updates) {
    await db
      .update(tokens)
      .set({
        duration: update.duration,
        inceptionRatio: update.inceptionRatio,
        updatedAt: update.updatedAt,
        value: update.value,
        yearlyYield: update.yearlyYield,
      })
      .where(eq(tokens.symbol, update.symbol))
  }
  return { skipped: computation.skipped, updated: computation.updates.length }
}
