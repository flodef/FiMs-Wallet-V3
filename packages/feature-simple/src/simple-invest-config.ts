import { FIMS_KNOWN_MINTS } from '@workspace/feature-fims/fims-constants'
import type { UiIconName } from '@workspace/ui/components/ui-icon-map'

// ─── Beginner invest catalog ────────────────────────────────────────────────
// The four risk categories the member picks from. Each target is one way to
// put stablecoins to work:
//   earn    — Jupiter Lend Earn deposit (par stable in, yield share out)
//   wrapped — custodial FiMs share (EURF/USDF): the fund invests for you
//   swap    — a plain Jupiter swap into the asset
// Fund tokens (FSOL/FiMs/FLiP) are deliberately absent: they are not
// tradable on Jupiter — the custodial shares are the beginner vehicle.

export type SimpleInvestCategoryId = 'fund' | 'performance' | 'secure' | 'top'

export type SimpleInvestKind = 'earn' | 'swap' | 'wrapped'

export interface SimpleInvestCategory {
  color: string
  icon: UiIconName
  id: SimpleInvestCategoryId
}

export const SIMPLE_INVEST_CATEGORIES: readonly SimpleInvestCategory[] = [
  { color: 'var(--color-green-500)', icon: 'shield', id: 'secure' },
  { color: 'var(--color-blue-500)', icon: 'landmark', id: 'fund' },
  { color: 'var(--color-violet-500)', icon: 'gem', id: 'top' },
  { color: 'var(--color-orange-500)', icon: 'rocket', id: 'performance' },
]

export interface SimpleInvestTarget {
  category: SimpleInvestCategoryId
  kind: SimpleInvestKind
  // For swaps the mint resolution prefers the pinned mint, then the token
  // row address (a compromised row cannot redirect pinned symbols).
  symbol: string
}

// Swappable catalog — curated, ordered by risk inside each category. Yield
// products and custodial shares join dynamically at runtime.
export const SIMPLE_INVEST_SWAPS: readonly SimpleInvestTarget[] = [
  { category: 'top', kind: 'swap', symbol: 'xBTC' },
  { category: 'top', kind: 'swap', symbol: 'ETH' },
  { category: 'performance', kind: 'swap', symbol: 'SOL' },
  { category: 'performance', kind: 'swap', symbol: 'JUPSOL' },
  { category: 'performance', kind: 'swap', symbol: 'JUP' },
  { category: 'performance', kind: 'swap', symbol: 'HYPE' },
  { category: 'performance', kind: 'swap', symbol: 'ZEC' },
]

export function simpleInvestMint(symbol: string, rowAddress: null | string | undefined): null | string {
  return FIMS_KNOWN_MINTS[symbol] ?? rowAddress ?? null
}

// Stablecoins a member can invest FROM, in preference order — the first
// non-empty balance becomes the default source.
export const SIMPLE_INVEST_SOURCE_SYMBOLS = ['EURC', 'USDC', 'USDG', 'USDT', 'PYUSD', 'USDS'] as const
