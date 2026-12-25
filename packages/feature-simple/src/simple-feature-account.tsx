import { useIsFetching, useQueryClient } from '@tanstack/react-query'
import type { Account } from '@workspace/db/account/account'
import { useSetting } from '@workspace/db-react/use-setting'
import { useFimsEndpoint, useFimsSignIn } from '@workspace/feature-fims/data-access/use-fims'
import { useFimsCurrency } from '@workspace/feature-fims/data-access/use-fims-currency'
import { FimsUiGauge } from '@workspace/feature-fims/fims-ui-gauge'
import { FimsUiHistoricChart } from '@workspace/feature-fims/fims-ui-historic-chart'
import { useTranslation } from '@workspace/i18n'
import { formatNumber } from '@workspace/i18n/format'
import { NATIVE_MINT } from '@workspace/solana-client/constants'
import { fimsStoredSessionToken } from '@workspace/solana-client/fims-session'
import { Button } from '@workspace/ui/components/button'
import { Skeleton } from '@workspace/ui/components/skeleton'
import { UiDonut } from '@workspace/ui/components/ui-donut'
import { UiIcon } from '@workspace/ui/components/ui-icon'
import { UiSparkline } from '@workspace/ui/components/ui-sparkline'
import { cn } from '@workspace/ui/lib/utils'
import { type TouchEvent, useEffect, useState } from 'react'
import { SimpleAssetPanel } from './simple-asset-panel.tsx'
import type { SimpleAssetPosition } from './simple-merge-positions.ts'
import { useSimpleAccount } from './simple-shell.tsx'
import { SimpleUiTokenIcon } from './simple-ui-token-icon.tsx'
import { useSimplePortfolio } from './use-simple-portfolio.ts'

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
  onOpen,
  onToggle,
  position,
  selected,
}: {
  hidden: boolean
  onOpen: () => void
  onToggle: () => void
  position: SimpleAssetPosition
  selected: boolean
}) {
  const { formatPrecise } = useFimsCurrency()
  const { t } = useTranslation('simple')
  const pnlPositive = (position.pnl ?? 0) >= 0
  const money = (value: number) => (hidden ? '•••' : formatPrecise(value))
  const [touchStart, setTouchStart] = useState<null | { x: number; y: number }>(null)

  // v1 swipe-left on the row opens the details panel: horizontal, dominant
  // and past 50px — vertical scrolling and plain taps never trigger it.
  const handleTouchEnd = (event: TouchEvent) => {
    if (!touchStart) return
    const touch = event.changedTouches[0]
    if (!touch) return
    const dx = touch.clientX - touchStart.x
    const dy = touch.clientY - touchStart.y
    setTouchStart(null)
    if (dx < -50 && Math.abs(dx) > Math.abs(dy)) onOpen()
  }

  return (
    <div
      className={cn('flex items-stretch transition-colors', selected ? 'bg-primary/10' : 'hover:bg-muted/50')}
      onTouchEnd={handleTouchEnd}
      onTouchStart={(event) => {
        const touch = event.changedTouches[0]
        if (touch) setTouchStart({ x: touch.clientX, y: touch.clientY })
      }}
    >
      <button
        aria-pressed={selected}
        className="flex min-w-0 flex-1 items-start gap-3 px-4 py-3.5 text-left"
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
      <button
        aria-label={t(($) => $.assetOpenPanel, { name: position.label ?? position.symbol })}
        className="flex min-h-11 w-11 shrink-0 items-center justify-center text-muted-foreground transition-colors hover:text-foreground"
        onClick={onOpen}
        type="button"
      >
        <UiIcon className="h-5 w-5" icon="chevronRight" />
      </button>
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

// Beginner "Mon Compte" — v1 parity: total + eye + refresh + yield badge,
// marker gains bar, v1 donut / gauge with shared selection, per-asset list
// including plain on-chain holdings, collapsible performance chart with a
// sparkline teaser, per-asset details drawer.
export function SimpleFeatureAccount() {
  const account = useSimpleAccount()
  const queryClient = useQueryClient()
  const { t } = useTranslation('simple')
  const { format, formatPrecise, formatShort } = useFimsCurrency()
  const portfolio = useSimplePortfolio(account)
  const { balances, displayedTotal, historic, member, positions, portfolioVolatility, summary, tokens, transactions } =
    portfolio

  const [privacySetting, setPrivacySetting] = useSetting('fimsPrivacyHidden')
  const hidden = privacySetting === 'true'
  const [visual, setVisual] = useState<'allocation' | 'risk'>('allocation')
  const [perfOpen, setPerfOpen] = useState(false)
  const [selectedKey, setSelectedKey] = useState<null | string>(null)
  const [panelIndex, setPanelIndex] = useState<null | number>(null)
  const money = (value: number) => (hidden ? '•••' : format(value))
  const moneyShort = (value: number) => (hidden ? '•••' : formatShort(value))

  // v1 donut data: one slice per asset, no grouping.
  const slices = positions.filter((p) => p.currentValue !== null && p.currentValue > 0)
  const selectedPosition = selectedKey ? (positions.find((p) => positionKey(p) === selectedKey) ?? null) : null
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

  if (portfolio.isLoading) {
    return (
      <div className="flex flex-col gap-6">
        <Skeleton className="h-16 w-64" />
        <Skeleton className="h-40 w-full rounded-xl" />
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
    )
  }

  const data = summary.data
  if (!member || !data) {
    return <SimpleAccountEmpty account={account} />
  }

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
      <UiDonut
        center={
          selectedPosition?.price != null ? (
            <span className="px-6 text-center font-medium text-sm tabular-nums">
              {t(($) => $.accountPrice)} : {formatPrecise(selectedPosition.price)}
            </span>
          ) : null
        }
        key={`donut-${visual}`}
        label={t(($) => $.accountAllocation)}
        onSelect={(key) => toggleSelected(key)}
        selectedKey={selectedKey}
        size={VISUAL_SIZE}
        slices={slices.map((slice, index) => ({
          color: DONUT_COLORS[index % DONUT_COLORS.length] ?? '#3b82f6',
          key: positionKey(slice),
          value: slice.currentValue as number,
        }))}
      />
    </div>
  )

  const gaugeBox = (
    <div className="mx-auto" style={{ height: VISUAL_SIZE, width: VISUAL_SIZE }}>
      {gaugeVolatility !== null ? (
        <FimsUiGauge key={`gauge-${visual}`} value={gaugeVolatility} />
      ) : (
        <div className="flex h-full w-full items-center justify-center text-center text-muted-foreground text-sm">
          {t(($) => $.accountRiskUnknown)}
        </div>
      )}
    </div>
  )

  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-3 pt-2">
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
          {positions.map((position, index) => {
            const key = positionKey(position)
            return (
              <AssetRow
                hidden={hidden}
                key={key}
                onOpen={() => setPanelIndex(index)}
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
                <UiSparkline color={SPARKLINE_COLOR} points={(historic.data ?? []).map((point) => point.total)} />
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

      <SimpleAssetPanel
        hidden={hidden}
        index={panelIndex}
        onClose={() => setPanelIndex(null)}
        onIndexChange={setPanelIndex}
        open={panelIndex !== null}
        positions={positions}
        tokens={tokens.data}
        total={displayedTotal}
        transactions={transactions}
      />
    </div>
  )
}
