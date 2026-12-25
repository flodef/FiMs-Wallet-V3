import { FIMS_KNOWN_MINTS } from '@workspace/feature-fims/fims-constants'
import { STABLE_MINTS } from '@workspace/feature-fims/fims-portfolio-pricing-provider'
import { bigIntToDecimal } from '@workspace/solana-client/big-int-to-decimal'
import { NATIVE_MINT } from '@workspace/solana-client/constants'

// Display shape unifying ledger-computed positions (healthy mode: invested
// and pnl known) with sheet fallback positions and plain on-chain holdings
// (no cost basis — invested/pnl stay null and hidden, never zeroed).
export interface SimpleAssetPosition {
  currentValue: null | number
  // True when the row comes from the fund ledger/sheet — drives the
  // invested/gains lines and the transactions section of the asset panel.
  fund?: boolean
  icon: null | string
  invested: null | number
  label: null | string
  mint: null | string
  pnl: null | number
  price: null | number
  symbol: string
  units: number
  volatility: null | number
}

export interface SimpleMergeTokenInfo {
  address: null | string
  symbol: string
  volatility: null | number
}

export interface SimpleMergeChainItem {
  balance: bigint
  decimals: number
  metadata?: { icon?: null | string; name?: null | string; symbol?: null | string } | null | undefined
  mint: string
  valueEur: null | number
}

const FUND_SYMBOLS = ['FiMs', 'FLiP', 'FSOL'] as const
const CHAIN_ROW_MIN_VALUE_EUR = 0.01

/** Merges ledger/sheet fund positions with plain on-chain holdings.
 *
 * An on-chain item is dropped when:
 *  - its mint is one of the protocol fund tokens (FiMs/FLiP/FSOL — known
 *    mints plus whatever address the token list serves for those symbols):
 *    those are member positions, already counted from the ledger;
 *  - its mint already backs a fund position row (same rule, generalized to
 *    whatever the ledger exposes);
 *  - it is worth nothing or less than a cent, or has no price at all.
 *
 * Everything else becomes a row with no cost basis: SOL gets its v1 label,
 * volatility is 0 for stablecoins, the token-list volatility when the list
 * knows the mint, null otherwise. Rows are sorted by value descending. */
export function mergeSimplePositions({
  chainItems,
  fundPositions,
  tokenList,
}: {
  chainItems: SimpleMergeChainItem[]
  fundPositions: SimpleAssetPosition[]
  tokenList: SimpleMergeTokenInfo[]
}): SimpleAssetPosition[] {
  const fundMints = new Set<string>()
  for (const symbol of FUND_SYMBOLS) {
    const known = FIMS_KNOWN_MINTS[symbol]
    if (known) fundMints.add(known)
  }
  for (const token of tokenList) {
    if (token.address && (FUND_SYMBOLS as readonly string[]).includes(token.symbol)) fundMints.add(token.address)
  }
  for (const position of fundPositions) {
    if (position.mint) fundMints.add(position.mint)
  }
  const volatilityByMint = new Map(
    tokenList.flatMap((token) => (token.address ? [[token.address, token.volatility] as const] : [])),
  )

  const chainPositions = new Map<string, SimpleAssetPosition>()
  for (const item of chainItems) {
    if (fundMints.has(item.mint) || chainPositions.has(item.mint)) continue
    const value = item.valueEur
    if (value === null || value < CHAIN_ROW_MIN_VALUE_EUR) continue
    const units = bigIntToDecimal(item.balance, item.decimals)
    const isSol = item.mint === NATIVE_MINT
    chainPositions.set(item.mint, {
      currentValue: value,
      icon: item.metadata?.icon ?? null,
      invested: null,
      label: isSol ? 'Solana' : (item.metadata?.name ?? null),
      mint: item.mint,
      pnl: null,
      price: units > 0 ? value / units : null,
      symbol: isSol ? 'SOL' : (item.metadata?.symbol ?? `${item.mint.slice(0, 4)}…`),
      units,
      volatility: STABLE_MINTS.has(item.mint) ? 0 : (volatilityByMint.get(item.mint) ?? null),
    })
  }

  // v1 rule: a fully exited token (units <= 0) leaves the list entirely —
  // sold tokens must not reappear as zero rows when the database comes back.
  const liveFundPositions = fundPositions.filter((position) => position.units > 0)
  return [...liveFundPositions, ...chainPositions.values()].sort(
    (a, b) => (b.currentValue ?? 0) - (a.currentValue ?? 0),
  )
}
