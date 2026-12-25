import type { Account } from '@workspace/db/account/account'
import { useNetworkActive } from '@workspace/db-react/use-network-active'
import {
  useFimsMember,
  useFimsMemberSummary,
  useFimsTokens,
  useFimsTransactions,
  useFimsUserHistoric,
} from '@workspace/feature-fims/data-access/use-fims'
import { FIMS_KNOWN_MINTS } from '@workspace/feature-fims/fims-constants'
import { STABLE_MINTS } from '@workspace/feature-fims/fims-portfolio-pricing-provider'
import {
  type FimsPortfolioVisualAsset,
  weightedFimsPortfolioVolatility,
} from '@workspace/feature-fims/fims-portfolio-visuals'
import { computeFimsPositions } from '@workspace/feature-fims/fims-positions'
import { useGetTokenBalancesState } from '@workspace/feature-portfolio/data-access/use-get-token-balances'
import { useMemo } from 'react'
import { mergeSimplePositions, type SimpleAssetPosition } from './simple-merge-positions.ts'

/** Shared data derivation of the beginner portfolio: member lookup, sheet /
 * ledger summary, merged positions (fund + plain on-chain), displayed total
 * and volatility. Both the account page and the profile header consume it —
 * the totals must never diverge. */
export function useSimplePortfolio(account: Account) {
  const network = useNetworkActive()
  const memberQuery = useFimsMember(account.publicKey, account)
  const member = memberQuery.member
  const summary = useFimsMemberSummary(member?.id, account)
  const tokens = useFimsTokens()
  const transactions = useFimsTransactions(member ? { userId: member.id } : undefined, account, !!member)
  const historic = useFimsUserHistoric(member?.id, account)
  const balances = useGetTokenBalancesState({ address: account.publicKey, network })

  const tokenBySymbol = useMemo(() => new Map((tokens.data ?? []).map((token) => [token.symbol, token])), [tokens.data])
  // Ledger positions are the truth when they load (per-asset invested/pnl).
  // While they are unavailable — degraded database mode errors the
  // transactions endpoint — the member summary still carries sheet-derived
  // positions: same units and values, no cost basis. Never merge the two.
  const fundPositions: SimpleAssetPosition[] = useMemo(() => {
    const volatilityOf = (symbol: string, mint: null | string) =>
      mint && STABLE_MINTS.has(mint) ? 0 : (tokenBySymbol.get(symbol)?.volatility ?? null)
    if (transactions.data) {
      return computeFimsPositions(transactions.data, tokens.data ?? []).map((p) => {
        const token = tokenBySymbol.get(p.symbol)
        const mint = token?.address ?? FIMS_KNOWN_MINTS[p.symbol] ?? null
        return {
          currentValue: p.currentValue,
          fund: true,
          icon: null,
          invested: p.invested,
          label: token?.label ?? null,
          mint,
          pnl: p.pnl,
          price: token?.value ?? null,
          symbol: p.symbol,
          units: p.units,
          volatility: volatilityOf(p.symbol, mint),
        }
      })
    }
    return (summary.data?.positions ?? [])
      .filter((p) => p.units > 0)
      .map((p) => {
        const token = tokenBySymbol.get(p.symbol)
        const mint = token?.address ?? FIMS_KNOWN_MINTS[p.symbol] ?? null
        return {
          currentValue: p.value,
          fund: true,
          icon: null,
          invested: null,
          label: token?.label ?? null,
          mint,
          pnl: null,
          price: p.price,
          symbol: p.symbol,
          units: p.units,
          volatility: volatilityOf(p.symbol, mint),
        }
      })
  }, [transactions.data, tokens.data, summary.data, tokenBySymbol])

  // Plain on-chain holdings (SOL, stablecoins, anything that is not already
  // a fund position) join the list like v1 did. Balance loading never blocks
  // the fund rows: the merge runs with whatever has arrived so far.
  const positions = useMemo(
    () => mergeSimplePositions({ chainItems: balances.items, fundPositions, tokenList: tokens.data ?? [] }),
    [balances.items, fundPositions, tokens.data],
  )

  // Displayed total = sheet/ledger summary + the appended on-chain values.
  const positionsTotal = useMemo(() => positions.reduce((sum, p) => sum + (p.currentValue ?? 0), 0), [positions])
  const fundPositionsTotal = useMemo(
    () => fundPositions.reduce((sum, p) => sum + (p.currentValue ?? 0), 0),
    [fundPositions],
  )
  const chainExtraTotal = positionsTotal - fundPositionsTotal
  const displayedTotal = (summary.data?.total ?? 0) + chainExtraTotal

  const visualAssets = useMemo<FimsPortfolioVisualAsset[]>(
    () =>
      positions
        .filter((p) => p.currentValue !== null && p.currentValue > 0 && p.mint !== null)
        .map((p) => ({
          mint: p.mint as string,
          priceEur: p.price,
          symbol: p.symbol,
          valueEur: p.currentValue as number,
          volatility: p.volatility,
        })),
    [positions],
  )
  const portfolioVolatility = useMemo(() => weightedFimsPortfolioVolatility(visualAssets), [visualAssets])

  return {
    balances,
    chainExtraTotal,
    displayedTotal,
    fundPositions,
    historic,
    isLoading: memberQuery.isLoading || summary.isLoading,
    member,
    portfolioVolatility,
    positions,
    summary,
    tokens,
    transactions,
    visualAssets,
  }
}
