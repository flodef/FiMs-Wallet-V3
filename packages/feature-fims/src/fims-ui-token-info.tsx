import { useTranslation } from '@workspace/i18n'
import { formatNumber } from '@workspace/i18n/format'
import { Badge } from '@workspace/ui/components/badge'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@workspace/ui/components/dialog'
import { UiLineChart } from '@workspace/ui/components/ui-line-chart'
import { UiLoader } from '@workspace/ui/components/ui-loader'
import { ellipsify } from '@workspace/ui/lib/ellipsify'
import { useMemo, useState } from 'react'
import { useFimsPrices } from './data-access/use-fims.tsx'
import { useFimsCurrency } from './data-access/use-fims-currency.tsx'
import type { FimsToken } from './fims-api.ts'
import { formatDate, formatPercent } from './fims-format.ts'
import { fimsPriceKey } from './fims-performance.ts'

import {
  FIMS_TOKEN_PERIODS,
  type FimsTokenPeriodKey,
  fimsRiskBand,
  fimsTokenPeriodRising,
  sliceFimsTokenPeriod,
} from './fims-token-periods.ts'

// v1 TokenInfo drawer: price, yield, risk band, inception price/date,
// description and the single-token price chart with a period selector.
export function FimsUiTokenInfo({
  onOpenChange,
  open,
  token,
}: {
  onOpenChange: (open: boolean) => void
  open: boolean
  token: FimsToken | null
}) {
  const { t } = useTranslation('fims')
  const { format, formatPreciseTick } = useFimsCurrency()
  const prices = useFimsPrices(token ? fimsPriceKey(token) : undefined)
  const [period, setPeriod] = useState<FimsTokenPeriodKey>('month')
  const periodLabels: Record<FimsTokenPeriodKey, string> = {
    day: t(($) => $.tokenInfoPeriod_day),
    month: t(($) => $.tokenInfoPeriod_month),
    quarter: t(($) => $.tokenInfoPeriod_quarter),
    week: t(($) => $.tokenInfoPeriod_week),
    year: t(($) => $.tokenInfoPeriod_year),
  }

  const points = useMemo(() => sliceFimsTokenPeriod(prices.data ?? [], period), [prices.data, period])
  const rising = fimsTokenPeriodRising(points)

  if (!token) return null
  const risk = fimsRiskBand(token.volatility ?? 0)

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {token.symbol} <span className="font-normal text-muted-foreground text-sm">{token.label}</span>
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            <span className="font-semibold text-lg">{token.value != null ? format(token.value) : '—'}</span>
            {token.yearlyYield != null ? <Badge variant="outline">{formatPercent(token.yearlyYield)}</Badge> : null}
            {token.volatility != null && risk ? (
              <Badge variant="outline">
                {t(($) => $.riskTitle)}: {t(($) => $[risk.label])}
              </Badge>
            ) : null}
          </div>
          <div className="grid grid-cols-2 gap-2 text-muted-foreground text-xs">
            {token.inceptionPrice != null ? (
              <div>
                {t(($) => $.tokenInfoInceptionPrice)}: {format(token.inceptionPrice)}
              </div>
            ) : null}
            {token.duration != null ? (
              <div>
                {t(($) => $.tokenInfoInception)}: {formatNumber(token.duration, { maximumFractionDigits: 0 })}{' '}
                {t(($) => $.tokenInfoDays)}
              </div>
            ) : null}
            {token.address ? (
              <div className="col-span-2 font-mono" title={token.address}>
                {ellipsify(token.address, 8)}
              </div>
            ) : null}
          </div>
          {token.description ? <p className="text-muted-foreground text-sm">{token.description}</p> : null}

          <div className="flex gap-1">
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
          {prices.isLoading ? (
            <UiLoader />
          ) : (
            <UiLineChart
              formatDate={(iso) => formatDate(iso)}
              formatDateTick={(iso) => formatDate(iso)}
              formatValue={formatPreciseTick}
              height={176}
              label={t(($) => $.chartPriceHistory)}
              points={points.map((point) => ({ date: point.date, values: { price: point.price } }))}
              series={[{ color: rising ? '#22c55e' : '#ef4444', key: 'price', label: token.symbol }]}
              showLegend={false}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
