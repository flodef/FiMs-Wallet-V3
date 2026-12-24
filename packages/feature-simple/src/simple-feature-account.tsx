import { useIsFetching, useQueryClient } from '@tanstack/react-query'
import type { Account } from '@workspace/db/account/account'
import { useNetworkActive } from '@workspace/db-react/use-network-active'
import { useSetting } from '@workspace/db-react/use-setting'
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
import { STABLE_MINTS } from '@workspace/feature-fims/fims-portfolio-pricing-provider'
import {
  type FimsPortfolioVisualAsset,
  weightedFimsPortfolioVolatility,
} from '@workspace/feature-fims/fims-portfolio-visuals'
import { computeFimsPositions } from '@workspace/feature-fims/fims-positions'
import { FimsUiGauge } from '@workspace/feature-fims/fims-ui-gauge'
import { FimsUiHistoricChart } from '@workspace/feature-fims/fims-ui-historic-chart'
import { useGetTokenBalancesState } from '@workspace/feature-portfolio/data-access/use-get-token-balances'
import { useTranslation } from '@workspace/i18n'
import { formatNumber } from '@workspace/i18n/format'
import { NATIVE_MINT } from '@workspace/solana-client/constants'
import { fimsStoredSessionToken } from '@workspace/solana-client/fims-session'
import { Button } from '@workspace/ui/components/button'
import { Skeleton } from '@workspace/ui/components/skeleton'
import { UiIcon } from '@workspace/ui/components/ui-icon'
import { cn } from '@workspace/ui/lib/utils'
import { useEffect, useMemo, useState } from 'react'
// biome-ignore lint/suspicious/noDeprecatedImports: Cell is the current PieChart slice API in this recharts version
import { Area, AreaChart, Cell, Pie, PieChart, ResponsiveContainer } from 'recharts'
import { mergeSimplePositions, type SimpleAssetPosition } from './simple-merge-positions.ts'
import { useSimpleAccount } from './simple-shell.tsx'
import { SimpleUiAvatar } from './simple-ui-avatar.tsx'
import { SimpleUiTokenIcon } from './simple-ui-token-icon.tsx'

// cspell:ignore sparkline

// v1 chart palette order: blue, emerald, violet, amber, gray, cyan, pink,
// lime, fuchsia — every asset its own slice, no "Other" grouping.
const DONUT_COLORS = ['#3b82f6', '#10b981', '#8b5cf6', '#f59e0b', '#6b7280', '#06b6d4', '#ec4899', '#84cc16', '#d946ef']
const SPARKLINE_COLOR = '#10b981'
// Donut and gauge share one fixed box so toggling between them — or hitting
// the unknown-risk state — never shifts the layout below.
const VISUAL_SIZE = 160

// v1 precision: the yearly-yield badge and the gains ratio carry two
// decimals ("1.98%", "11.99%").
const formatPercent2 = (value: number) => formatNumber(value, { maximumFractionDigits: 2, style: 'percent' })

const positionKey = (position: SimpleAssetPosition) => position.mint ?? position.symbol

// v1 MarkerBar: a grey track, a colored segment growing from the marker
// position with a 1s animation, and a small vertical marker at the value.
function MarkerBar({
  maxValue,
  minValue,
  positive,
  value,
}: {
  maxValue: number
  minValue: number
  positive: boolean
  value: number
}) {
  const [animatedMin, setAnimatedMin] = useState(value)
  const [animatedMax, setAnimatedMax] = useState(value)

  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setAnimatedMin(minValue)
      setAnimatedMax(maxValue)
      return
    }
    setAnimatedMin(value)
    setAnimatedMax(value)
    const timeout = setTimeout(() => {
      setAnimatedMin(minValue)
      setAnimatedMax(maxValue)
    }, 100)
    return () => clearTimeout(timeout)
  }, [minValue, maxValue, value])

  const color = positive ? 'var(--color-green-500)' : 'var(--color-red-500)'
  return (
    <div className="relative h-2">
      <div className="absolute inset-0 rounded-full bg-muted" />
      <div
        className={cn(
          'absolute h-full rounded-full',
          animatedMin === animatedMax ? '' : 'transition-all duration-1000',
        )}
        style={{
          backgroundColor: color,
          left: `${Math.min(animatedMin, animatedMax)}%`,
          width: `${Math.abs(animatedMax - animatedMin)}%`,
        }}
      />
      <div
        className="absolute -top-1 h-4 w-1 rounded-full ring-2 ring-background"
        style={{ backgroundColor: color, left: `${value - 0.22}%` }}
      />
    </div>
  )
}

function AssetRow({
  hidden,
  onToggle,
  position,
  selected,
}: {
  hidden: boolean
  onToggle: () => void
  position: SimpleAssetPosition
  selected: boolean
}) {
  const { formatPrecise } = useFimsCurrency()
  const { t } = useTranslation('simple')
  const pnlPositive = (position.pnl ?? 0) >= 0
  const money = (value: number) => (hidden ? '•••' : formatPrecise(value))
  return (
    <button
      aria-pressed={selected}
      className={cn(
        'flex w-full items-start gap-3 px-4 py-3.5 text-left transition-colors',
        selected ? 'bg-primary/10' : 'hover:bg-muted/50',
      )}
      onClick={onToggle}
      type="button"
    >
      <SimpleUiTokenIcon icon={position.icon} mint={position.mint} symbol={position.symbol} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate font-medium">{position.label ?? position.symbol}</span>
        <span className="text-muted-foreground text-sm tabular-nums">
          {position.price != null ? formatPrecise(position.price) : '—'}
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
          {hidden ? '•••' : formatNumber(position.units, { maximumFractionDigits: 4 })} {position.symbol}
        </span>
        <span className="font-semibold tabular-nums">
          {position.currentValue != null ? money(position.currentValue) : '—'}
        </span>
      </div>
    </button>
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
// yield badge, marker gains bar, v1 donut / gauge with shared selection,
// per-asset list including plain on-chain holdings, collapsible performance
// chart with a sparkline teaser.
export function SimpleFeatureAccount() {
  const account = useSimpleAccount()
  const network = useNetworkActive()
  const queryClient = useQueryClient()
  const { t } = useTranslation('simple')
  const { format, formatPrecise, formatShort } = useFimsCurrency()
  const memberQuery = useFimsMember(account.publicKey, account)
  const member = memberQuery.member
  const summary = useFimsMemberSummary(member?.id, account)
  const tokens = useFimsTokens()
  const transactions = useFimsTransactions(member ? { userId: member.id } : undefined, account, !!member)
  const historic = useFimsUserHistoric(member?.id, account)
  const balances = useGetTokenBalancesState({ address: account.publicKey, network })

  const [privacySetting, setPrivacySetting] = useSetting('fimsPrivacyHidden')
  const hidden = privacySetting === 'true'
  const [visual, setVisual] = useState<'allocation' | 'risk'>('allocation')
  const [perfOpen, setPerfOpen] = useState(false)
  const [selectedKey, setSelectedKey] = useState<null | string>(null)
  const money = (value: number) => (hidden ? '•••' : format(value))
  const moneyShort = (value: number) => (hidden ? '•••' : formatShort(value))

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
  const portfolioVolatility = useMemo(() => weightedFimsPortfolioVolatility(visualAssets), [visualAssets])

  // v1 donut data: one slice per asset, no grouping.
  const slices = useMemo(() => positions.filter((p) => p.currentValue !== null && p.currentValue > 0), [positions])
  const selectedPosition = useMemo(
    () => (selectedKey ? (positions.find((p) => positionKey(p) === selectedKey) ?? null) : null),
    [positions, selectedKey],
  )
  // v1 rule: the gauge shows the selected asset's volatility when one is
  // selected, otherwise the portfolio's. An asset with unknown volatility
  // falls back to the portfolio figure rather than lying with a zero.
  const gaugeVolatility = selectedPosition?.volatility != null ? selectedPosition.volatility : portfolioVolatility
  const toggleSelected = (key: string) => setSelectedKey((current) => (current === key ? null : key))

  const isFetching = useIsFetching({ queryKey: ['fims'] }) > 0 || balances.isLoading
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['fims'] })
    balances.refetch()
  }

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

  // v1 gainsBar math: the bar is a percentage scale from the marker.
  const ratioPercent = (data.profitRatio ?? 0) * 100
  const isOverKill = ratioPercent > 100
  const overKillValue = isOverKill ? 10000 / (ratioPercent + 100) : 0
  const markerValue = isOverKill ? overKillValue : profitPositive ? 0 : 100
  const markerMin = isOverKill ? overKillValue : profitPositive ? 0 : Math.max(0, 100 - Math.abs(ratioPercent))
  const markerMax = isOverKill ? 100 : profitPositive ? ratioPercent : 100

  // v1 warning, only on proven data: balances fully loaded, no error, no
  // partial read — a failed RPC must never raise it.
  const solItem = balances.items.find((item) => item.mint === NATIVE_MINT)
  const noSolWarning =
    !balances.isLoading &&
    !balances.isError &&
    !balances.isPartial &&
    balances.items.length > 0 &&
    (solItem?.balance ?? 0n) === 0n

  const donutBox = (
    <div className="relative mx-auto" style={{ height: VISUAL_SIZE, width: VISUAL_SIZE }}>
      <div className="h-full w-full [&_.recharts-sector:focus]:outline-none [&_.recharts-sector]:outline-none [&_.recharts-surface]:outline-none [&_.recharts-wrapper]:outline-none">
        <ResponsiveContainer height="100%" width="100%">
          <PieChart>
            <Pie
              data={slices}
              dataKey="currentValue"
              endAngle={-270}
              innerRadius="66%"
              isAnimationActive={false}
              nameKey="symbol"
              outerRadius="100%"
              startAngle={90}
              stroke="var(--background)"
              strokeWidth={1}
            >
              {slices.map((slice, index) => {
                const key = positionKey(slice)
                return (
                  <Cell
                    className="cursor-pointer"
                    fill={DONUT_COLORS[index % DONUT_COLORS.length] ?? '#3b82f6'}
                    key={key}
                    onClick={() => toggleSelected(key)}
                    opacity={selectedKey && selectedKey !== key ? 0.3 : 1}
                  />
                )
              })}
            </Pie>
          </PieChart>
        </ResponsiveContainer>
      </div>
      {selectedPosition?.price != null ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <span className="px-6 text-center font-medium text-sm tabular-nums">
            {t(($) => $.accountPrice)} : {formatPrecise(selectedPosition.price)}
          </span>
        </div>
      ) : null}
    </div>
  )

  const gaugeBox = (
    <div className="mx-auto" style={{ height: VISUAL_SIZE, width: VISUAL_SIZE }}>
      {gaugeVolatility !== null ? (
        <FimsUiGauge value={gaugeVolatility} />
      ) : (
        <div className="flex h-full w-full items-center justify-center text-center text-muted-foreground text-sm">
          {t(($) => $.accountRiskUnknown)}
        </div>
      )}
    </div>
  )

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
            <Button onClick={() => void setPrivacySetting(hidden ? 'false' : 'true')} size="icon" variant="ghost">
              <UiIcon icon={hidden ? 'eyeOff' : 'watch'} />
              <span className="sr-only">
                {hidden ? t(($) => $.accountShowAmounts) : t(($) => $.accountHideAmounts)}
              </span>
            </Button>
            <Button onClick={refresh} size="icon" variant="ghost">
              <UiIcon className={cn(isFetching && 'animate-spin')} icon="refresh" />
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

        {data.invested != null && profitKnown ? (
          <div className="space-y-1.5">
            <div className="flex items-baseline gap-2 text-sm tabular-nums">
              {data.invested ? (
                <span className="hidden whitespace-nowrap text-muted-foreground min-[420px]:inline">
                  {t(($) => $.accountInvested)} {money(data.invested)}
                </span>
              ) : null}
              <span className="ml-auto whitespace-nowrap">
                <span className="text-muted-foreground">
                  {profitPositive ? t(($) => $.accountGains) : t(($) => $.accountLoss)} :{' '}
                </span>
                <span
                  className={cn(
                    'font-medium',
                    profitPositive ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400',
                  )}
                >
                  {money(data.profit ?? 0)}
                  {data.profitRatio != null ? ` (${formatPercent2(data.profitRatio)})` : ''}
                </span>
              </span>
            </div>
            {data.profitRatio != null && data.profitRatio !== 0 ? (
              <MarkerBar maxValue={markerMax} minValue={markerMin} positive={profitPositive} value={markerValue} />
            ) : null}
          </div>
        ) : null}

        {slices.length ? (
          <div className="flex items-center gap-3">
            <div className="flex shrink-0 flex-col gap-1 sm:hidden">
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
            <div className="flex min-w-0 flex-1 items-center justify-center gap-6">
              <div className={cn(visual === 'allocation' ? 'block' : 'hidden', 'sm:block')}>{donutBox}</div>
              <div className={cn(visual === 'risk' ? 'block' : 'hidden', 'sm:block')}>{gaugeBox}</div>
            </div>
          </div>
        ) : null}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="font-semibold text-base">{t(($) => $.accountAssets)}</h2>
        {noSolWarning ? (
          <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-amber-700 text-sm dark:text-amber-400">
            {t(($) => $.accountNoSol)}
          </p>
        ) : null}
        <div className="flex flex-col divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card">
          {positions.map((position) => {
            const key = positionKey(position)
            return (
              <AssetRow
                hidden={hidden}
                key={key}
                onToggle={() => toggleSelected(key)}
                position={position}
                selected={selectedKey === key}
              />
            )
          })}
          {positions.length === 0 ? (
            <p className="px-4 py-6 text-center text-muted-foreground text-sm">{t(($) => $.accountNoAssets)}</p>
          ) : null}
        </div>
      </section>

      {(historic.data ?? []).length > 1 ? (
        <section className="flex flex-col rounded-2xl border border-border bg-card">
          <button
            aria-expanded={perfOpen}
            className="flex w-full items-center gap-2 px-4 py-3 font-semibold text-base"
            onClick={() => setPerfOpen((open) => !open)}
            type="button"
          >
            <span className="shrink-0">{t(($) => $.accountPerfTitle)}</span>
            {!perfOpen ? (
              <span className="h-10 min-w-0 flex-1">
                <ResponsiveContainer height="100%" width="100%">
                  <AreaChart data={historic.data ?? []} margin={{ bottom: 0, left: 0, right: 0, top: 0 }}>
                    <Area
                      dataKey="total"
                      fill={SPARKLINE_COLOR}
                      fillOpacity={0.15}
                      isAnimationActive={false}
                      stroke={SPARKLINE_COLOR}
                      strokeWidth={1.5}
                      type="monotone"
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </span>
            ) : null}
            <UiIcon
              className={cn('ml-auto shrink-0 transition-transform', perfOpen ? '' : '-rotate-90')}
              icon="chevronDown"
            />
          </button>
          {perfOpen ? (
            <div className="px-2 pb-3">
              <FimsUiHistoricChart
                className="h-80 w-full"
                format={money}
                formatTick={moneyShort}
                points={historic.data ?? []}
              />
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  )
}
