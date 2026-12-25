import { useTranslation } from '@workspace/i18n'
import { formatDateTime } from '@workspace/i18n/format'
import { UiLineChart } from '@workspace/ui/components/ui-line-chart'
import { formatDate } from './fims-format.ts'

export type HistoricChartPoint = { date: string; invested: number; total: null | number }

// v1 palette: invested indigo, total fuchsia — distinct in light and dark.
const INVESTED_COLOR = '#6366f1'
const TOTAL_COLOR = '#d946ef'

/** Shared invested-vs-value area chart (member history, tontine, treasury).
 *
 * `format` renders full amounts (tooltip); `formatTick` renders the compact
 * axis amounts — short currency is what fits, the fixed axis width clips
 * long labels down to their trailing digits otherwise. Both closures are
 * caller-provided so privacy mode can mask them. */
export function FimsUiHistoricChart({
  className,
  format,
  formatTick,
  height = 256,
  points,
}: {
  className?: string
  format: (value: number) => string
  formatTick?: ((value: number) => string) | undefined
  height?: number
  points: HistoricChartPoint[]
}) {
  const { t } = useTranslation('fims')
  const investedLabel = t(($) => $.chartInvested)
  const totalLabel = t(($) => $.chartTotal)
  return (
    <UiLineChart
      className={className ?? 'w-full'}
      formatDate={(iso) => formatDate(iso)}
      formatDateTick={(iso) => formatDateTime(iso, { month: 'short', year: '2-digit' })}
      formatTick={formatTick}
      formatValue={format}
      height={height}
      label={`${investedLabel} / ${totalLabel}`}
      points={points.map((point) => ({ date: point.date, values: { invested: point.invested, total: point.total } }))}
      series={[
        { color: INVESTED_COLOR, fill: true, key: 'invested', label: investedLabel },
        { color: TOTAL_COLOR, fill: true, key: 'total', label: totalLabel },
      ]}
    />
  )
}
