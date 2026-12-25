// cspell:ignore mois
import { useFimsPrices } from '@workspace/feature-fims/data-access/use-fims'
import { useFimsCurrency } from '@workspace/feature-fims/data-access/use-fims-currency'
import type { FimsToken, FimsTransaction } from '@workspace/feature-fims/fims-api'
import { formatDate } from '@workspace/feature-fims/fims-format'
import { fimsPriceKey } from '@workspace/feature-fims/fims-performance'
import {
  FIMS_TOKEN_PERIODS,
  type FimsTokenPeriodKey,
  fimsRiskBand,
  fimsTokenPeriodRising,
  sliceFimsTokenPeriod,
} from '@workspace/feature-fims/fims-token-periods'
import { FimsTxTypeLabel } from '@workspace/feature-fims/fims-tx-type-label'
import { useTranslation } from '@workspace/i18n'
import { formatNumber } from '@workspace/i18n/format'
import { Button } from '@workspace/ui/components/button'
import { UiDrawer } from '@workspace/ui/components/ui-drawer'
import { UiIcon } from '@workspace/ui/components/ui-icon'
import { UiLineChart } from '@workspace/ui/components/ui-line-chart'
import { cn } from '@workspace/ui/lib/utils'
import { useMemo, useState } from 'react'
import type { SimpleAssetPosition } from './simple-merge-positions.ts'
import { SimpleUiTokenIcon } from './simple-ui-token-icon.tsx'

// v1 TokenDetails + TokenInfo, hand-written: one drawer per asset with a
// "details" view (units, invested/gains, total, per-token transactions) and
// an "info" view (price, yield, risk, share, creation, description, price
// chart). Switching the asset with ‹ › keeps the current view, like v1.

// v1 formatDuration: "il y a X ans et Y mois" — years+months, months
// alone, or days under a month. A hook (not a nested closure) so the i18n
// extractor attributes the keys to the simple namespace.
function useFormatDurationDays() {
  const { t } = useTranslation('simple')
  return (days: number) => {
    const years = Math.floor(days / 365)
    const months = Math.floor((days % 365) / 30)
    const parts: string[] = []
    if (years > 0) parts.push(t(($) => $.assetDurationYear, { count: years }))
    if (months > 0) parts.push(t(($) => $.assetDurationMonth, { count: months }))
    const body =
      parts.length === 0
        ? t(($) => $.assetDurationDay, { count: Math.max(1, Math.floor(days)) })
        : parts.join(` ${t(($) => $.assetDurationAnd)} `)
    return t(($) => $.assetDurationAgo, { duration: body })
  }
}

function PanelRow({ label, value, valueClass }: { label: string; value: React.ReactNode; valueClass?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="text-muted-foreground text-sm">{label}</span>
      <span className={cn('font-medium tabular-nums', valueClass)}>{value}</span>
    </div>
  )
}

function AssetTransactions({
  hidden,
  position,
  transactions,
}: {
  hidden: boolean
  position: SimpleAssetPosition
  transactions: { data?: FimsTransaction[] | undefined; isError: boolean }
}) {
  const { t } = useTranslation('simple')
  const { formatPrecise } = useFimsCurrency()
  const rows = useMemo(
    () => (transactions.data ?? []).filter((tx) => tx.token === position.symbol),
    [transactions.data, position.symbol],
  )
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <h3 className="shrink-0 font-semibold text-sm">{t(($) => $.assetTransactions)}</h3>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {transactions.isError ? (
          <p className="py-4 text-center text-muted-foreground text-sm">{t(($) => $.assetTxError)}</p>
        ) : rows.length === 0 ? (
          <p className="py-4 text-center text-muted-foreground text-sm">{t(($) => $.assetTxEmpty)}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {rows.map((tx) => {
              const units = tx.amount == null ? null : Number(tx.amount)
              return (
                <li className="flex items-baseline gap-2 py-2 text-sm" key={tx.requestId ?? tx.id}>
                  <span className="shrink-0 text-muted-foreground tabular-nums">{formatDate(tx.date)}</span>
                  <span className="min-w-0 flex-1 truncate">
                    <FimsTxTypeLabel transaction={tx} />
                  </span>
                  <span
                    className={cn(
                      'shrink-0 tabular-nums',
                      tx.movement >= 0 ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400',
                    )}
                  >
                    {hidden ? '•••' : `${tx.movement >= 0 ? '+' : ''}${formatPrecise(tx.movement)}`}
                  </span>
                  {units != null ? (
                    <span className="shrink-0 text-muted-foreground tabular-nums">
                      {hidden
                        ? '•••'
                        : `${formatNumber(Math.abs(units), { maximumFractionDigits: 4 })} ${position.symbol}`}
                    </span>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}

function AssetInfoView({
  position,
  share,
  token,
}: {
  position: SimpleAssetPosition
  share: null | number
  token: FimsToken | undefined
}) {
  const { t } = useTranslation('simple')
  const { t: tf } = useTranslation('fims')
  const { formatPrecise, formatPreciseTick } = useFimsCurrency()
  const [period, setPeriod] = useState<FimsTokenPeriodKey>('month')
  const prices = useFimsPrices(token ? fimsPriceKey(token) : undefined)
  const points = useMemo(() => sliceFimsTokenPeriod(prices.data ?? [], period), [prices.data, period])
  const rising = fimsTokenPeriodRising(points)

  const periodLabels: Record<FimsTokenPeriodKey, string> = {
    day: tf(($) => $.tokenInfoPeriod_day),
    month: tf(($) => $.tokenInfoPeriod_month),
    quarter: tf(($) => $.tokenInfoPeriod_quarter),
    week: tf(($) => $.tokenInfoPeriod_week),
    year: tf(($) => $.tokenInfoPeriod_year),
  }
  const formatDurationDays = useFormatDurationDays()
  const volatility = token?.volatility ?? position.volatility
  const risk = volatility != null ? fimsRiskBand(volatility) : null

  return (
    <div className="flex flex-col gap-3">
      {position.price != null ? (
        <PanelRow label={t(($) => $.assetPrice)} value={formatPrecise(position.price)} />
      ) : null}
      {token?.yearlyYield != null ? (
        <PanelRow
          label={t(($) => $.assetYearlyYield)}
          value={
            <span
              className={cn(
                'rounded-full px-2 py-0.5 font-medium text-sm tabular-nums',
                token.yearlyYield >= 0
                  ? 'bg-green-500/15 text-green-600 dark:text-green-400'
                  : 'bg-red-500/15 text-red-600 dark:text-red-400',
              )}
            >
              {formatNumber(token.yearlyYield, { maximumFractionDigits: 2, style: 'percent' })}
            </span>
          }
        />
      ) : null}
      {volatility != null && risk ? (
        <PanelRow
          label={t(($) => $.assetVolatility)}
          value={`${formatNumber(volatility, { style: 'percent' })} — ${t(($) => $.assetRisk)} : ${tf(($) => $[risk.label])}`}
        />
      ) : null}
      {share != null ? (
        <PanelRow
          label={t(($) => $.assetDistribution)}
          value={formatNumber(share, { maximumFractionDigits: 1, style: 'percent' })}
        />
      ) : null}
      {token?.duration != null ? (
        <PanelRow label={t(($) => $.assetCreation)} value={formatDurationDays(token.duration)} />
      ) : null}
      {token?.inceptionPrice != null ? (
        <PanelRow label={t(($) => $.assetInitPrice)} value={formatPrecise(token.inceptionPrice)} />
      ) : null}
      {token?.description ? (
        <div className="flex flex-col gap-1">
          <span className="text-muted-foreground text-sm">{t(($) => $.assetDescription)}</span>
          <p className="text-sm">{token.description}</p>
        </div>
      ) : null}
      {token ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-semibold text-sm">{t(($) => $.assetHistoric)}</h3>
            <div className="flex flex-wrap justify-end gap-1">
              {FIMS_TOKEN_PERIODS.map((item) => (
                <button
                  aria-pressed={period === item.key}
                  className={
                    period === item.key
                      ? 'inline-flex items-center rounded-md border border-transparent bg-primary px-2.5 py-0.5 font-semibold text-primary-foreground text-xs'
                      : 'inline-flex items-center rounded-md border border-input bg-transparent px-2.5 py-0.5 font-semibold text-foreground text-xs hover:bg-muted'
                  }
                  key={item.key}
                  onClick={() => setPeriod(item.key)}
                  type="button"
                >
                  {periodLabels[item.key]}
                </button>
              ))}
            </div>
          </div>
          {points.length > 1 ? (
            <UiLineChart
              formatDate={(iso) => formatDate(iso)}
              formatDateTick={(iso) => formatDate(iso)}
              formatValue={formatPreciseTick}
              height={176}
              label={tf(($) => $.chartPriceHistory)}
              points={points.map((point) => ({ date: point.date, values: { price: point.price } }))}
              series={[{ color: rising ? '#22c55e' : '#ef4444', key: 'price', label: token.symbol }]}
              showLegend={false}
            />
          ) : (
            <p className="py-4 text-center text-muted-foreground text-sm">{t(($) => $.assetNoData)}</p>
          )}
        </div>
      ) : null}
    </div>
  )
}

export function SimpleAssetPanel({
  hidden,
  index,
  infoOnly = false,
  onClose,
  onIndexChange,
  open,
  positions,
  tokens,
  total,
  transactions,
}: {
  hidden: boolean
  index: null | number
  // Community usage: fund tokens carry no member holdings, so the details
  // view (units/invested) is meaningless — open straight on the info view
  // and hide the navigation back to details.
  infoOnly?: boolean
  onClose: () => void
  onIndexChange: (index: number) => void
  open: boolean
  positions: SimpleAssetPosition[]
  tokens: FimsToken[] | undefined
  total: number
  transactions: { data?: FimsTransaction[] | undefined; isError: boolean }
}) {
  const { t } = useTranslation('simple')
  const { formatPrecise } = useFimsCurrency()
  const [view, setView] = useState<'details' | 'info'>(infoOnly ? 'info' : 'details')
  const [lastOpen, setLastOpen] = useState(open)
  if (lastOpen !== open) {
    setLastOpen(open)
    if (!open) setView(infoOnly ? 'info' : 'details')
  }

  // Keep the last non-null position through the close animation: the
  // parent clears the index as soon as open flips, but the drawer slides
  // out for 200ms and must not blank mid-animation.
  const livePosition = index == null ? null : (positions[index] ?? null)
  const [kept, setKept] = useState<{ positions: SimpleAssetPosition[]; value: SimpleAssetPosition | null }>({
    positions,
    value: null,
  })
  if (positions !== kept.positions) {
    setKept({ positions, value: livePosition })
  } else if (livePosition && livePosition !== kept.value) {
    setKept({ positions, value: livePosition })
  }
  const position = livePosition ?? kept.value
  const count = positions.length
  const cycle = (delta: number) => {
    if (index == null || count === 0) return
    onIndexChange((index + delta + count) % count)
  }

  const token = useMemo(() => {
    if (!position) return undefined
    return (
      (tokens ?? []).find((item) => item.symbol === position.symbol) ??
      (tokens ?? []).find((item) => item.address != null && item.address === position.mint)
    )
  }, [tokens, position])

  const money = (value: number) => (hidden ? '•••' : formatPrecise(value))
  const share = position?.currentValue != null && total > 0 ? position.currentValue / total : null
  const knowsBasis = position?.fund === true && position.invested != null && position.pnl != null
  const pnlPositive = (position?.pnl ?? 0) >= 0

  return (
    <UiDrawer label={t(($) => $.assetPanelLabel)} onClose={onClose} open={open}>
      {position ? (
        <div className="flex h-full flex-col">
          <header className="flex shrink-0 items-center gap-1 border-border border-b px-2 py-2">
            <Button aria-label={t(($) => $.assetPrev)} onClick={() => cycle(-1)} size="icon" variant="ghost">
              <UiIcon icon="chevronLeft" />
            </Button>
            <div className="flex min-w-0 flex-1 items-center justify-center gap-2">
              <SimpleUiTokenIcon icon={position.icon} mint={position.mint} symbol={position.symbol} />
              <span className="truncate font-semibold text-base">{position.label ?? position.symbol}</span>
            </div>
            <Button aria-label={t(($) => $.assetNext)} onClick={() => cycle(1)} size="icon" variant="ghost">
              <UiIcon icon="chevronRight" />
            </Button>
            <Button aria-label={t(($) => $.assetClose)} onClick={onClose} size="icon" variant="ghost">
              <UiIcon icon="x" />
            </Button>
          </header>

          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4">
            {view === 'details' ? (
              <>
                <div className="flex flex-col gap-2">
                  <PanelRow
                    label={t(($) => $.assetUnits)}
                    value={
                      hidden
                        ? '•••'
                        : `${formatNumber(position.units, { maximumFractionDigits: 4 })} ${position.symbol}`
                    }
                  />
                  {knowsBasis ? (
                    <>
                      <PanelRow
                        label={(position.invested ?? 0) >= 0 ? t(($) => $.assetInvested) : t(($) => $.assetWithdrawn)}
                        value={money(Math.abs(position.invested ?? 0))}
                      />
                      <PanelRow
                        label={pnlPositive ? t(($) => $.accountGains) : t(($) => $.accountLoss)}
                        value={`${pnlPositive ? '+' : ''}${money(position.pnl ?? 0)}`}
                        valueClass={cn(
                          pnlPositive ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400',
                        )}
                      />
                    </>
                  ) : null}
                  {position.currentValue != null ? (
                    <PanelRow
                      label={t(($) => $.accountTotal)}
                      value={money(position.currentValue)}
                      valueClass="font-semibold"
                    />
                  ) : null}
                </div>
                {position.fund ? (
                  <AssetTransactions hidden={hidden} position={position} transactions={transactions} />
                ) : null}
              </>
            ) : (
              <AssetInfoView position={position} share={share} token={token} />
            )}
          </div>

          {infoOnly ? null : (
            <footer className="shrink-0 border-border border-t px-4 py-3">
              {view === 'details' ? (
                <Button className="w-full" onClick={() => setView('info')} variant="outline">
                  {t(($) => $.assetLearnMore)}
                  <UiIcon className="ml-1 h-4 w-4" icon="chevronRight" />
                </Button>
              ) : (
                <Button className="w-full" onClick={() => setView('details')} variant="outline">
                  <UiIcon className="mr-1 h-4 w-4" icon="chevronLeft" />
                  {t(($) => $.assetBack)}
                </Button>
              )}
            </footer>
          )}
        </div>
      ) : null}
    </UiDrawer>
  )
}
