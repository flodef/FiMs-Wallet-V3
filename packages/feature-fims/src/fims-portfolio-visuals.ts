export interface FimsPortfolioVisualAsset {
  mint: string
  priceEur: null | number
  symbol: string
  valueEur: number
  volatility: null | number
}

export interface FimsPortfolioAllocationSlice extends FimsPortfolioVisualAsset {
  isOther: boolean
  ratio: number
}

// Groups the dust tail (< 1% of the wallet each) into one synthetic slice so
// the donut stays readable on small wallets with many token accounts.
export function groupFimsPortfolioAllocation(
  assets: FimsPortfolioVisualAsset[],
  otherLabel: string,
): { slices: FimsPortfolioAllocationSlice[]; totalValue: number } {
  const byMint = new Map<string, FimsPortfolioVisualAsset>()
  for (const asset of assets) {
    const existing = byMint.get(asset.mint)
    if (existing) existing.valueEur += asset.valueEur
    else byMint.set(asset.mint, { ...asset })
  }
  const mergedAssets = [...byMint.values()]
  const totalValue = mergedAssets.reduce((sum, asset) => sum + asset.valueEur, 0)
  if (totalValue <= 0) return { slices: [], totalValue: 0 }
  const sorted = [...mergedAssets].sort((a, b) => b.valueEur - a.valueEur)
  const main: FimsPortfolioAllocationSlice[] = []
  const dust: FimsPortfolioAllocationSlice[] = []
  for (const asset of sorted) {
    const slice = { ...asset, isOther: false, ratio: asset.valueEur / totalValue }
    if (slice.ratio < 0.01) dust.push(slice)
    else main.push(slice)
  }
  if (dust.length > 0) {
    const valueEur = dust.reduce((sum, asset) => sum + asset.valueEur, 0)
    main.push({
      isOther: true,
      mint: 'other',
      priceEur: null,
      ratio: valueEur / totalValue,
      symbol: otherLabel,
      valueEur,
      volatility: null,
    })
  }
  return { slices: main, totalValue }
}

// Unknown volatility values are excluded from both numerator and denominator;
// stablecoins simply contribute their explicit zero.
export function weightedFimsPortfolioVolatility(assets: FimsPortfolioVisualAsset[]): null | number {
  const known = assets.filter((asset) => asset.volatility !== null && asset.valueEur > 0)
  const totalValue = known.reduce((sum, asset) => sum + asset.valueEur, 0)
  if (totalValue <= 0) return null
  return known.reduce((sum, asset) => sum + (asset.volatility ?? 0) * asset.valueEur, 0) / totalValue
}

export function resolveFimsDisplayedVolatility(
  selected: FimsPortfolioVisualAsset | null | undefined,
  portfolioVolatility: null | number,
): null | number {
  return selected?.volatility ?? portfolioVolatility
}
