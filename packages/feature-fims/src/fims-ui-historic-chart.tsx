import { useTranslation } from '@workspace/i18n'
import { formatDateTime } from '@workspace/i18n/format'
import { useId } from 'react'
import { Area, AreaChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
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
  points,
}: {
  className?: string
  format: (value: number) => string
  formatTick?: ((value: number) => string) | undefined
  points: HistoricChartPoint[]
}) {
  const { t } = useTranslation('fims')
  const gradientId = useId().replace(/[^a-zA-Z0-9]/g, '')
  const data = points.map((point) => ({ ...point, total: point.total ?? undefined }))
  const tick = formatTick ?? format

  return (
    <div className={className ?? 'h-64 w-full'}>
      <ResponsiveContainer height="100%" width="100%">
        <AreaChart data={data} margin={{ bottom: 0, left: 0, right: 8, top: 8 }}>
          <defs>
            <linearGradient id={`fimsChartInvested${gradientId}`} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor={INVESTED_COLOR} stopOpacity={0.35} />
              <stop offset="100%" stopColor={INVESTED_COLOR} stopOpacity={0.05} />
            </linearGradient>
            <linearGradient id={`fimsChartTotal${gradientId}`} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor={TOTAL_COLOR} stopOpacity={0.35} />
              <stop offset="100%" stopColor={TOTAL_COLOR} stopOpacity={0.05} />
            </linearGradient>
          </defs>
          <CartesianGrid className="stroke-muted" strokeDasharray="3 3" vertical={false} />
          <XAxis
            className="text-xs"
            dataKey="date"
            minTickGap={40}
            tickFormatter={(iso: string) => formatDateTime(iso, { month: 'short', year: '2-digit' })}
            tickLine={false}
          />
          <YAxis
            className="text-xs"
            domain={['auto', 'auto']}
            tickFormatter={(value: number) => tick(value)}
            tickLine={false}
            width={65}
          />
          <Tooltip
            contentStyle={{
              background: 'var(--popover)',
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius)',
              color: 'var(--popover-foreground)',
            }}
            formatter={(value, _name, item) => [
              typeof value === 'number' ? format(value) : '—',
              // `name` is the translated series label, never the data key —
              // keying on it used to rename both series with the total label.
              (item as { dataKey?: string })?.dataKey === 'invested'
                ? t(($) => $.chartInvested)
                : t(($) => $.chartTotal),
            ]}
            labelFormatter={(iso) => formatDate(String(iso))}
            labelStyle={{ color: 'var(--popover-foreground)' }}
          />
          <Legend />
          <Area
            dataKey="invested"
            fill={`url(#fimsChartInvested${gradientId})`}
            name={t(($) => $.chartInvested)}
            stroke={INVESTED_COLOR}
            strokeWidth={2}
            type="monotone"
          />
          <Area
            dataKey="total"
            fill={`url(#fimsChartTotal${gradientId})`}
            name={t(($) => $.chartTotal)}
            stroke={TOTAL_COLOR}
            strokeWidth={2}
            type="monotone"
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  )
}
