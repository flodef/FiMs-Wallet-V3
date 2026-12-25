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

export type SimpleInvestKind = 'basket' | 'earn' | 'info' | 'swap' | 'wrapped'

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

// Swappable catalog — curated per the product spec: Secure = EUR/USD
// stablecoins, Top = BTC/ETH/XRP, Performance = JUPSOL/ZEC/HYPE (SOL and JUP
// sit in the same volatility band and belong there too).
export const SIMPLE_INVEST_SWAPS: readonly SimpleInvestTarget[] = [
  { category: 'secure', kind: 'swap', symbol: 'EURC' },
  { category: 'secure', kind: 'swap', symbol: 'USDC' },
  { category: 'secure', kind: 'swap', symbol: 'USDG' },
  { category: 'secure', kind: 'swap', symbol: 'USDT' },
  { category: 'top', kind: 'swap', symbol: 'xBTC' },
  { category: 'top', kind: 'swap', symbol: 'ETH' },
  { category: 'top', kind: 'swap', symbol: 'wXRP' },
  { category: 'performance', kind: 'swap', symbol: 'JUPSOL' },
  { category: 'performance', kind: 'swap', symbol: 'ZEC' },
  { category: 'performance', kind: 'swap', symbol: 'HYPE' },
  { category: 'performance', kind: 'swap', symbol: 'SOL' },
  { category: 'performance', kind: 'swap', symbol: 'JUP' },
]

// Jupiter baskets are not tradable SPL tokens — they are minted inside
// Jupiter's own UI, so the beginner wallet deep-links instead of quoting.
export interface SimpleInvestBasket {
  composition: string
  name: string
  slug: string
  url: string
}

export const SIMPLE_INVEST_BASKETS: readonly SimpleInvestBasket[] = [
  {
    composition: 'cbBTC 76% · ETH 15% · wXRP 4% · SOL 3% · HYPE 1% · ZEC 1%',
    name: 'Crypto 6',
    slug: 'crypto-6',
    url: 'https://jup.ag/spot/baskets/crypto-6',
  },
  {
    composition: 'jlUSDC 25% · ONyc 25% · PRIME 25% · PST 25%',
    name: '4USD+',
    slug: '4usd-plus',
    url: 'https://jup.ag/spot/baskets/4usd-plus',
  },
]

export function simpleInvestMint(symbol: string, rowAddress: null | string | undefined): null | string {
  return FIMS_KNOWN_MINTS[symbol] ?? rowAddress ?? null
}

// Stablecoins a member can invest FROM, in preference order — the first
// non-empty balance becomes the default source.
export const SIMPLE_INVEST_SOURCE_SYMBOLS = ['EURC', 'USDC', 'USDG', 'USDT', 'PYUSD', 'USDS'] as const
