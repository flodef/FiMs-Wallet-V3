import { useQueryClient } from '@tanstack/react-query'
import type { Account } from '@workspace/db/account/account'
import { useNetworkActive } from '@workspace/db-react/use-network-active'
import {
  useFimsEndpoint,
  useFimsMember,
  useFimsMemberSummary,
  useFimsSignIn,
  useFimsTokens,
  useFimsTransactions,
  useFimsUserHistoric,
} from '@workspace/feature-fims/data-access/use-fims'
import { useFimsCurrency } from '@workspace/feature-fims/data-access/use-fims-currency'
import { FIMS_KNOWN_MINTS } from '@workspace/feature-fims/fims-constants'
import { formatPercent } from '@workspace/feature-fims/fims-format'
import { STABLE_MINTS } from '@workspace/feature-fims/fims-portfolio-pricing-provider'
import {
  type FimsPortfolioVisualAsset,
  groupFimsPortfolioAllocation,
  weightedFimsPortfolioVolatility,
} from '@workspace/feature-fims/fims-portfolio-visuals'
import { computeFimsPositions } from '@workspace/feature-fims/fims-positions'
import { FimsUiHistoricChart } from '@workspace/feature-fims/fims-ui-historic-chart'
import { FimsUiRiskGauge } from '@workspace/feature-fims/fims-ui-portfolio-extras'
import { useGetTokenBalancesState } from '@workspace/feature-portfolio/data-access/use-get-token-balances'
import { useTranslation } from '@workspace/i18n'
import { formatNumber } from '@workspace/i18n/format'
import { fimsStoredSessionToken } from '@workspace/solana-client/fims-session'
import { Button } from '@workspace/ui/components/button'
import { Skeleton } from '@workspace/ui/components/skeleton'
import { UiIcon } from '@workspace/ui/components/ui-icon'
import { cn } from '@workspace/ui/lib/utils'
import { useMemo, useState } from 'react'
// biome-ignore lint/suspicious/noDeprecatedImports: Cell is the current PieChart slice API in this recharts version
import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from 'recharts'
import { mergeSimplePositions, type SimpleAssetPosition } from './simple-merge-positions.ts'
import { useSimpleAccount } from './simple-shell.tsx'
import { SimpleUiAvatar } from './simple-ui-avatar.tsx'
import { SimpleUiTokenIcon } from './simple-ui-token-icon.tsx'

const DONUT_COLORS = ['#6366f1', '#22c55e', '#f59e0b', '#ef4444', '#8b5cf6', '#06b6d4', '#ec4899']

// v1 precision: the yearly-yield badge and the gains ratio carry two
// decimals ("1.98%", "11.99%") where the allocation legend stays terse.
const formatPercent2 = (value: number) => formatNumber(value, { maximumFractionDigits: 2, style: 'percent' })

function AssetRow({ hidden, position }: { hidden: boolean; position: SimpleAssetPosition }) {
  const { format } = useFimsCurrency()
  const { t } = useTranslation('simple')
  const pnlPositive = (position.pnl ?? 0) >= 0
  const money = (value: number) => (hidden ? '•••' : format(value))
  return (
    <div className="flex items-start gap-3 px-4 py-3.5">
      <SimpleUiTokenIcon icon={position.icon} mint={position.mint} symbol={position.symbol} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate font-medium">{position.label ?? position.symbol}</span>
        <span className="text-muted-foreground text-sm tabular-nums">
          {position.price != null ? money(position.price) : '—'}
        </span>
        {position.invested != null && position.pnl != null ? (
          <span className="text-muted-foreground text-sm tabular-nums">
            {t(($) => $.accountInvested)} {money(position.invested)}
            {' · '}
            <span
              className={cn(
                'font-medium',
                pnlPositive ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400',
              )}
            >
              {pnlPositive ? t(($) => $.accountGains) : t(($) => $.accountLoss)} {pnlPositive ? '+' : ''}
              {money(position.pnl)}
            </span>
          </span>
        ) : null}
      </div>
      <div className="flex flex-col items-end gap-0.5">
        <span className="text-muted-foreground text-sm tabular-nums">
          {formatNumber(position.units, { maximumFractionDigits: 4 })} {position.symbol}
        </span>
        <span className="font-semibold tabular-nums">
          {position.currentValue != null ? money(position.currentValue) : '—'}
        </span>
      </div>
    </div>
  )
}

// Empty state: either this wallet really belongs to no member, or it belongs
// to a PRIVATE member and anonymous reads cannot prove it. The sign-in button
// covers the second case — one explicit signature, then everything refetches.
function SimpleAccountEmpty({ account }: { account: Account }) {
  const { t } = useTranslation('simple')
  const apiEndpoint = useFimsEndpoint()
  const signIn = useFimsSignIn(account)
  const hasToken = !!fimsStoredSessionToken(apiEndpoint, account.publicKey)
  return (
    <div className="flex flex-col items-center gap-4 pt-10 text-center">
      <p className="text-muted-foreground">{t(($) => $.accountEmpty)}</p>
      {hasToken ? null : (
        <div className="flex flex-col items-center gap-2 rounded-2xl border border-border bg-card p-4">
          <p className="text-muted-foreground text-sm">{t(($) => $.accountSignInBody)}</p>
          <Button disabled={signIn.isPending} onClick={() => signIn.mutate()} type="button">
            {signIn.isPending ? t(($) => $.accountSignInPending) : t(($) => $.accountSignInAction)}
          </Button>
        </div>
      )}
    </div>
  )
}

// Beginner "Mon Compte" — v1 parity: identity header, total + eye + refresh +
// yield badge, gains bar, allocation donut / risk gauge toggle, per-asset list
// including plain on-chain holdings, collapsible performance chart.
export function SimpleFeatureAccount() {
  const account = useSimpleAccount()
  const network = useNetworkActive()
  const queryClient = useQueryClient()
  const { t } = useTranslation('simple')
  const { format } = useFimsCurrency()
  const memberQuery = useFimsMember(account.publicKey, account)
  const member = memberQuery.member
  const summary = useFimsMemberSummary(member?.id, account)
  const tokens = useFimsTokens()
  const transactions = useFimsTransactions(member ? { userId: member.id } : undefined, account, !!member)
  const historic = useFimsUserHistoric(member?.id, account)
  const balances = useGetTokenBalancesState({ address: account.publicKey, network })

  const [hidden, setHidden] = useState(false)
  const [visual, setVisual] = useState<'allocation' | 'risk'>('allocation')
  const [perfOpen, setPerfOpen] = useState(false)
  const money = (value: number) => (hidden ? '•••' : format(value))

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
  // The merge carries fund positions unchanged, so the chain-only share is
  // the difference between the two sums.
  const positionsTotal = useMemo(() => positions.reduce((sum, p) => sum + (p.currentValue ?? 0), 0), [positions])
  const fundPositionsTotal = useMemo(
    () => fundPositions.reduce((sum, p) => sum + (p.currentValue ?? 0), 0),
    [fundPositions],
  )
  const chainExtraTotal = positionsTotal - fundPositionsTotal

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
  const allocation = useMemo(
    () =>
      groupFimsPortfolioAllocation(
        visualAssets,
        t(($) => $.allocationOther),
      ),
    [visualAssets, t],
  )
  const portfolioVolatility = useMemo(() => weightedFimsPortfolioVolatility(visualAssets), [visualAssets])

  if (memberQuery.isLoading || summary.isLoading) {
    return (
      <div className="flex flex-col gap-6">
        <Skeleton className="h-12 w-48" />
        <Skeleton className="h-16 w-64" />
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
    )
  }

  const data = summary.data
  if (!member || !data) {
    return <SimpleAccountEmpty account={account} />
  }

  // v1 total: the fund summary plus the plain on-chain holdings — e.g.
  // 800.71 € of FiMs tokens + 3.52 € of SOL = 804.23 € displayed.
  const displayedTotal = data.total + chainExtraTotal
  const profitKnown = data.profit != null
  const profitPositive = (data.profit ?? 0) >= 0

  const invested = data.invested != null ? Math.max(0, data.invested) : null
  const gains = profitKnown ? Math.max(0, data.profit ?? 0) : 0
  const loss = profitKnown ? Math.min(0, data.profit ?? 0) : 0
  const barTotal = invested != null ? invested + gains - loss || 1 : 1

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['fims'] })
    balances.refetch()
  }

  return (
    <div className="flex flex-col gap-6">
      <header className="flex items-center gap-3 pt-2">
        <SimpleUiAvatar name={member?.name ?? '?'} size="lg" />
        <div className="flex flex-col">
          <p className="font-semibold text-lg">{member?.name ?? t(($) => $.accountHello)}</p>
          <p className="text-muted-foreground text-sm">{t(($) => $.accountTotal)}</p>
        </div>
      </header>

      <section className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <p
            className={cn(
              'min-w-0 font-semibold text-4xl tabular-nums tracking-tight',
              profitKnown
                ? profitPositive
                  ? 'text-green-600 dark:text-green-400'
                  : 'text-red-600 dark:text-red-400'
                : '',
            )}
          >
            {money(displayedTotal)}
          </p>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <Button onClick={() => setHidden((value) => !value)} size="icon" variant="ghost">
              <UiIcon icon={hidden ? 'eyeOff' : 'watch'} />
              <span className="sr-only">
                {hidden ? t(($) => $.accountShowAmounts) : t(($) => $.accountHideAmounts)}
              </span>
            </Button>
            <Button onClick={refresh} size="icon" variant="ghost">
              <UiIcon icon="refresh" />
              <span className="sr-only">{t(($) => $.accountRefresh)}</span>
            </Button>
            {data.yearlyRate != null ? (
              <span
                className={cn(
                  'rounded-full px-2 py-0.5 font-medium text-sm tabular-nums',
                  data.yearlyRate >= 0
                    ? 'bg-green-500/15 text-green-600 dark:text-green-400'
                    : 'bg-red-500/15 text-red-600 dark:text-red-400',
                )}
              >
                {formatPercent2(data.yearlyRate)}
              </span>
            ) : null}
          </div>
        </div>

        {invested != null && profitKnown ? (
          <div className="space-y-1.5">
            <p className="text-sm tabular-nums">
              <span className="text-muted-foreground">{t(($) => $.accountGains)} : </span>
              <span
                className={cn(
                  'font-medium',
                  profitPositive ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400',
                )}
              >
                {money(data.profit ?? 0)}
                {data.profitRatio != null ? ` (${formatPercent2(data.profitRatio)})` : ''}
              </span>
            </p>
            <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div className="bg-muted-foreground/60" style={{ width: `${(invested / barTotal) * 100}%` }} />
              {gains > 0 ? <div className="bg-green-500" style={{ width: `${(gains / barTotal) * 100}%` }} /> : null}
              {loss < 0 ? <div className="bg-red-500" style={{ width: `${(-loss / barTotal) * 100}%` }} /> : null}
            </div>
          </div>
        ) : null}

        {allocation.slices.length ? (
          <div className="flex items-center gap-3">
            <div className="flex shrink-0 flex-col gap-1">
              <Button
                aria-pressed={visual === 'allocation'}
                onClick={() => setVisual('allocation')}
                size="icon"
                variant={visual === 'allocation' ? 'secondary' : 'ghost'}
              >
                <UiIcon icon="portfolio" />
                <span className="sr-only">{t(($) => $.accountAllocation)}</span>
              </Button>
              <Button
                aria-pressed={visual === 'risk'}
                onClick={() => setVisual('risk')}
                size="icon"
                variant={visual === 'risk' ? 'secondary' : 'ghost'}
              >
                <UiIcon icon="gauge" />
                <span className="sr-only">{t(($) => $.accountRisk)}</span>
              </Button>
            </div>
            <div className="min-w-0 flex-1">
              {visual === 'allocation' ? (
                <div className="h-44 w-full">
                  <ResponsiveContainer height="100%" width="100%">
                    <PieChart>
                      <Pie
                        data={allocation.slices}
                        dataKey="valueEur"
                        innerRadius="55%"
                        nameKey="symbol"
                        outerRadius="80%"
                        paddingAngle={2}
                      >
                        {allocation.slices.map((slice, index) => (
                          <Cell fill={DONUT_COLORS[index % DONUT_COLORS.length] ?? '#6366f1'} key={slice.mint} />
                        ))}
                      </Pie>
                      <Tooltip formatter={(value) => (typeof value === 'number' ? money(value) : value)} />
                    </PieChart>
                  </ResponsiveContainer>
                </div>
              ) : portfolioVolatility !== null ? (
                <FimsUiRiskGauge hidden={hidden} volatility={portfolioVolatility} />
              ) : (
                <p className="py-8 text-center text-muted-foreground text-sm">{t(($) => $.accountRiskUnknown)}</p>
              )}
            </div>
          </div>
        ) : null}
        {allocation.slices.length && visual === 'allocation' ? (
          <div className="flex flex-wrap justify-center gap-x-2 gap-y-1 text-xs">
            {allocation.slices.map((slice, index) => (
              <span className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5" key={slice.mint}>
                <span
                  className="inline-block size-2 rounded-full"
                  style={{ background: DONUT_COLORS[index % DONUT_COLORS.length] ?? '#6366f1' }}
                />
                <span>{slice.symbol}</span>
                <span>{formatPercent(slice.ratio)}</span>
                <span>{money(slice.valueEur)}</span>
              </span>
            ))}
          </div>
        ) : null}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="font-semibold text-base">{t(($) => $.accountAssets)}</h2>
        <div className="flex flex-col divide-y divide-border rounded-2xl border border-border bg-card">
          {positions.map((position) => (
            <AssetRow hidden={hidden} key={position.mint ?? position.symbol} position={position} />
          ))}
          {positions.length === 0 ? (
            <p className="px-4 py-6 text-center text-muted-foreground text-sm">{t(($) => $.accountNoAssets)}</p>
          ) : null}
        </div>
      </section>

      {(historic.data ?? []).length > 1 ? (
        <section className="flex flex-col rounded-2xl border border-border bg-card">
          <button
            aria-expanded={perfOpen}
            className="flex w-full items-center justify-between px-4 py-3 font-semibold text-base"
            onClick={() => setPerfOpen((open) => !open)}
            type="button"
          >
            {t(($) => $.accountPerfTitle)}
            <UiIcon className={cn('transition-transform', perfOpen ? '' : '-rotate-90')} icon="chevronDown" />
          </button>
          {perfOpen ? (
            <div className="px-2 pb-3">
              <FimsUiHistoricChart format={money} points={historic.data ?? []} />
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  )
}
