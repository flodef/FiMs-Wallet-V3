import { useTranslation } from '@workspace/i18n'
import { formatNumber } from '@workspace/i18n/format'
import { Button } from '@workspace/ui/components/button'
import { UiIcon } from '@workspace/ui/components/ui-icon'
import { cn } from '@workspace/ui/lib/utils'
import { useMemo, useState } from 'react'
// biome-ignore lint/suspicious/noDeprecatedImports: Cell is the current PieChart slice API in this recharts version
import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from 'recharts'
import { useFimsCurrency } from './data-access/use-fims-currency.tsx'
import type { FimsMemberSummary, FimsToken, FimsUserHistoricPoint } from './fims-api.ts'
import { formatPercent } from './fims-format.ts'
import {
  type FimsPortfolioAllocationSlice,
  type FimsPortfolioVisualAsset,
  groupFimsPortfolioAllocation,
  resolveFimsDisplayedVolatility,
  weightedFimsPortfolioVolatility,
} from './fims-portfolio-visuals.ts'
import { FimsUiHistoricChart } from './fims-ui-historic-chart.tsx'

const DONUT_COLORS = ['#6366f1', '#22c55e', '#f59e0b', '#ef4444', '#8b5cf6', '#06b6d4', '#ec4899']

// v1 portfolio visuals: allocation donut, risk gauge, member gains bar and
// the invested-vs-total performance chart. Allocation and risk describe the
// whole on-chain wallet, so they do not depend on the signed member summary.
export function FimsUiPortfolioExtras({
  assets,
  historic,
  sessionRecovery,
  summary,
  tokens,
}: {
  assets: FimsPortfolioVisualAsset[]
  historic: FimsUserHistoricPoint[]
  sessionRecovery?: { action: () => void; reason: string } | undefined
  summary?: FimsMemberSummary | undefined
  tokens: FimsToken[]
}) {
  const { t } = useTranslation('fims')
  const { format } = useFimsCurrency()
  const [hidden, setHidden] = useState(false)
  const [selectedMint, setSelectedMint] = useState<null | string>(null)
  const [mobileView, setMobileView] = useState<'allocation' | 'risk'>('allocation')
  const money = (value: number) => (hidden ? '•••' : format(value))

  const allocation = useMemo(
    () =>
      groupFimsPortfolioAllocation(
        assets,
        t(($) => $.allocationOther),
      ),
    [assets, t],
  )
  const portfolioVolatility = useMemo(() => weightedFimsPortfolioVolatility(assets), [assets])
  const selected = selectedMint ? (allocation.slices.find((slice) => slice.mint === selectedMint) ?? null) : null
  const displayedVolatility = resolveFimsDisplayedVolatility(selected, portfolioVolatility)

  const invested = Math.max(0, summary?.invested ?? 0)
  const profit = summary?.profit ?? 0
  // In database-rescue mode invested/profit are null: the bar below is not
  // rendered at all (unknown must not look like zero) — see the gate.
  const gains = Math.max(0, profit)
  const loss = Math.min(0, profit)
  const barTotal = invested + gains - loss || 1

  const toggleSlice = (slice: FimsPortfolioAllocationSlice) => {
    if (slice.isOther) return
    setSelectedMint((current) => (current === slice.mint ? null : slice.mint))
  }

  const allocationPanel = allocation.slices.length ? (
    <div className="space-y-2">
      <div className="text-center text-muted-foreground text-xs">{t(($) => $.allocationTitle)}</div>
      <div className="h-40 w-full">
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
                <Cell
                  cursor={slice.isOther ? undefined : 'pointer'}
                  fill={DONUT_COLORS[index % DONUT_COLORS.length] ?? '#6366f1'}
                  key={slice.mint}
                  onClick={() => toggleSlice(slice)}
                  opacity={selected && selected.mint !== slice.mint ? 0.35 : 1}
                />
              ))}
            </Pie>
            <Tooltip formatter={(value) => (typeof value === 'number' ? money(value) : value)} />
          </PieChart>
        </ResponsiveContainer>
      </div>
      <div className="flex flex-wrap justify-center gap-x-2 gap-y-1 text-xs">
        {allocation.slices.map((slice, index) => (
          <button
            className={cn('inline-flex items-center gap-1 rounded-full border px-2 py-0.5', {
              'border-primary bg-primary/10': selected?.mint === slice.mint,
              'text-muted-foreground': slice.isOther,
            })}
            disabled={slice.isOther}
            key={slice.mint}
            onClick={() => toggleSlice(slice)}
            type="button"
          >
            <span
              className="inline-block size-2 rounded-full"
              style={{ background: DONUT_COLORS[index % DONUT_COLORS.length] ?? '#6366f1' }}
            />
            <span>{slice.symbol}</span>
            <span>{formatPercent(slice.ratio)}</span>
            <span>{money(slice.valueEur)}</span>
          </button>
        ))}
      </div>
    </div>
  ) : null

  const riskPanel =
    displayedVolatility !== null ? <FimsUiRiskGauge hidden={hidden} volatility={displayedVolatility} /> : null

  return (
    <div className={cn('space-y-4', summary || sessionRecovery ? 'border-t pt-4' : '')}>
      <div className="flex items-center justify-end">
        <Button onClick={() => setHidden((value) => !value)} size="icon" variant="ghost">
          <UiIcon icon={hidden ? 'eyeOff' : 'watch'} />
          <span className="sr-only">{hidden ? t(($) => $.privacyShow) : t(($) => $.privacyHide)}</span>
        </Button>
      </div>

      {summary && summary.invested != null && summary.profit != null ? (
        <div className="space-y-1">
          <div className="flex h-3 w-full overflow-hidden rounded-full bg-muted">
            <div className="bg-muted-foreground/60" style={{ width: `${(invested / barTotal) * 100}%` }} />
            {gains > 0 ? <div className="bg-green-500" style={{ width: `${(gains / barTotal) * 100}%` }} /> : null}
            {loss < 0 ? <div className="bg-red-500" style={{ width: `${(-loss / barTotal) * 100}%` }} /> : null}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-muted-foreground text-xs">
            <span>
              {t(($) => $.labelInvested)}: {money(invested)}
            </span>
            <span className={profit < 0 ? 'text-red-500' : 'text-green-500'}>
              {t(($) => $.labelPnl)}: {money(profit)}
              {summary.profitRatio != null ? ` (${formatPercent(summary.profitRatio)})` : ''}
            </span>
            {summary.yearlyRate != null ? (
              <span className="rounded-full border px-2 py-0.5">
                {t(($) => $.summaryYearlyYield)}: {formatPercent(summary.yearlyRate)}
              </span>
            ) : null}
          </div>
        </div>
      ) : sessionRecovery ? (
        <div className="space-y-2 rounded-md border p-3 text-sm">
          <p className="font-medium">{t(($) => $.sessionLoginTitle)}</p>
          <p className="text-muted-foreground text-xs">{t(($) => $.sessionLoginBody)}</p>
          <p className="text-muted-foreground text-xs">{sessionRecovery.reason}</p>
          <Button onClick={sessionRecovery.action} size="sm">
            {t(($) => $.sessionLoginAction)}
          </Button>
        </div>
      ) : null}

      {allocation.slices.length === 0 ? (
        <div className="rounded-md border border-yellow-500/40 bg-yellow-500/10 p-3 text-sm">
          <p className="font-medium">{t(($) => $.emptyWalletTitle)}</p>
          <p className="text-muted-foreground text-xs">
            {t(($) => $.emptyWalletBody, { tokens: tokens.map((token) => token.symbol).join(', ') })}
          </p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 rounded-md border p-1 text-center text-xs sm:hidden">
            <button
              className={cn(
                'rounded-sm px-2 py-1',
                mobileView === 'allocation' ? 'bg-primary text-primary-foreground' : '',
              )}
              onClick={() => setMobileView('allocation')}
              type="button"
            >
              {t(($) => $.allocationTitle)}
            </button>
            <button
              className={cn('rounded-sm px-2 py-1', mobileView === 'risk' ? 'bg-primary text-primary-foreground' : '')}
              onClick={() => setMobileView('risk')}
              type="button"
            >
              {t(($) => $.riskShort)}
            </button>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            {allocationPanel ? (
              <div className={cn(mobileView === 'allocation' ? 'block' : 'hidden', 'sm:block')}>{allocationPanel}</div>
            ) : null}
            {riskPanel ? (
              <div className={cn(mobileView === 'risk' ? 'block' : 'hidden', 'sm:block')}>{riskPanel}</div>
            ) : null}
          </div>
          {selected ? (
            <div className="space-y-1 rounded-md border p-2 text-center text-xs">
              <div className="font-semibold text-sm">{selected.symbol}</div>
              <div className="flex flex-wrap justify-center gap-x-4 gap-y-1 text-muted-foreground">
                <span>
                  {t(($) => $.allocationPrice)}: {selected.priceEur === null ? '—' : money(selected.priceEur)}
                </span>
                <span>
                  {t(($) => $.allocationValue)}: {money(selected.valueEur)}
                </span>
              </div>
              <Button onClick={() => setSelectedMint(null)} size="sm" variant="ghost">
                {t(($) => $.allocationAll)}
              </Button>
            </div>
          ) : null}
        </>
      )}

      {summary && historic.length > 1 ? (
        <div className="space-y-1">
          <div className="text-center text-muted-foreground text-xs">{t(($) => $.perfTitle)}</div>
          <FimsUiHistoricChart format={money} points={historic} />
        </div>
      ) : null}
    </div>
  )
}

// Semicircle gauge mapping portfolio-weighted volatility (0–1) onto the v1
// five-band risk scale.
export function FimsUiRiskGauge({ hidden, volatility }: { hidden: boolean; volatility: number }) {
  const { t } = useTranslation('fims')
  const bands = [
    { color: '#22c55e', label: t(($) => $.riskVeryLow), max: 0.2 },
    { color: '#84cc16', label: t(($) => $.riskLow), max: 0.4 },
    { color: '#f59e0b', label: t(($) => $.riskMedium), max: 0.6 },
    { color: '#f97316', label: t(($) => $.riskHigh), max: 0.8 },
    { color: '#ef4444', label: t(($) => $.riskVeryHigh), max: 1 },
  ]
  const clamped = Math.min(1, Math.max(0, volatility))
  const band = bands.find((item) => clamped <= item.max) ?? bands.at(-1)
  const angle = -90 + clamped * 180
  return (
    <div className="space-y-1">
      <div className="text-center text-muted-foreground text-xs">{t(($) => $.riskTitle)}</div>
      <svg className="mx-auto" height="90" role="img" viewBox="0 0 200 105" width="180">
        <title>{t(($) => $.riskTitle)}</title>
        {bands.map((item, index) => {
          const from = index === 0 ? 0 : (bands[index - 1]?.max ?? 0)
          const a0 = Math.PI - from * Math.PI
          const a1 = Math.PI - item.max * Math.PI
          const x0 = 100 + 80 * Math.cos(a0)
          const y0 = 100 - 80 * Math.sin(a0)
          const x1 = 100 + 80 * Math.cos(a1)
          const y1 = 100 - 80 * Math.sin(a1)
          return (
            <path
              d={`M ${x0} ${y0} A 80 80 0 0 1 ${x1} ${y1}`}
              fill="none"
              key={item.label}
              stroke={item.color}
              strokeWidth="14"
            />
          )
        })}
        <line
          stroke="var(--foreground)"
          strokeWidth="3"
          transform={`rotate(${angle} 100 100)`}
          x1="100"
          x2="100"
          y1="100"
          y2="32"
        />
        <circle cx="100" cy="100" fill="var(--foreground)" r="5" />
      </svg>
      <div className="text-center font-medium text-sm" style={{ color: band?.color }}>
        {band?.label} {!hidden ? `(${formatNumber(volatility, { maximumFractionDigits: 2 })})` : ''}
      </div>
    </div>
  )
}
