import { cn } from '@workspace/ui/lib/utils'
import { useId, useMemo, useState } from 'react'
import { useMeasure } from '../hooks/use-measure.ts'
import {
  buildSeriesPath,
  logTicks,
  nearestIndex,
  niceTicks,
  scaleLinear,
  scaleLog,
  tickDecimals,
  timeTickTimestamps,
} from '../lib/chart-math.ts'

export interface UiLineChartSeries {
  color: string
  fill?: boolean
  key: string
  label: string
}

export interface UiLineChartPoint {
  date: string
  values: Record<string, null | number | undefined>
}

interface HoverState {
  index: number
  x: number
  y: number
}

/** Hand-written SVG time-series chart. X positions are real TIME (points may
 * be irregularly spaced), Y ticks are round 1/2/5 steps (linear) or 1/2/5
 * decade multiples over the exact data extent (log), nulls break the lines
 * unless connectNulls. Hover/touch-drag shows a vertical cursor plus a
 * popover-styled tooltip clamped inside the chart; touch-action pan-y keeps
 * the page scrollable.
 *
 * `formatValue`/`formatTick` receive (value, decimals): decimals is derived
 * from the tick step so narrow ranges never print duplicate labels. */
export function UiLineChart({
  className,
  connectNulls = false,
  formatDate = (iso) => iso,
  formatDateTick = (iso) => iso,
  formatTick,
  formatValue,
  height = 256,
  label = 'chart',
  points,
  scale = 'linear',
  series,
  showLegend = true,
}: {
  className?: string
  connectNulls?: boolean
  formatDate?: (iso: string) => string
  formatDateTick?: (iso: string) => string
  formatTick?: ((value: number, decimals: number) => string) | undefined
  formatValue: (value: number, decimals: number) => string
  height?: number
  label?: string
  points: UiLineChartPoint[]
  scale?: 'linear' | 'log'
  series: UiLineChartSeries[]
  showLegend?: boolean
}) {
  const { ref, width } = useMeasure<HTMLDivElement>()
  const gradientId = useId().replace(/[^a-zA-Z0-9]/g, '')
  const [hover, setHover] = useState<HoverState | null>(null)

  const tick = formatTick ?? formatValue

  const model = useMemo(() => {
    if (width <= 0 || points.length === 0) return null
    const times = points.map((point) => Date.parse(point.date))
    if (times.some((time) => !Number.isFinite(time))) return null
    const minT = Math.min(...times)
    const maxT = Math.max(...times)

    // Y domain over every series value; log scales drop non-positive values.
    const allValues = points.flatMap((point) =>
      series.map((s) => point.values[s.key]).filter((v): v is number => v != null && Number.isFinite(v)),
    )
    if (!allValues.length) return null
    const positive = allValues.filter((v) => v > 0)
    if (scale === 'log' && !positive.length) return null

    // 1. Ticks first — they depend on data only, not on the margins.
    let yTicks: number[]
    let yMin: number
    let yMax: number
    if (scale === 'log') {
      const result = logTicks(Math.min(...positive), Math.max(...positive))
      yTicks = result.ticks
      yMin = result.min
      yMax = result.max
    } else {
      const result = niceTicks(Math.min(...allValues), Math.max(...allValues), 4)
      yTicks = result.ticks
      yMin = result.min
      yMax = result.max
    }

    // 2. Decimals from the tightest tick spacing — two adjacent labels must
    // never print the same text.
    let minStep = Number.POSITIVE_INFINITY
    for (let i = 1; i < yTicks.length; i++) {
      const spacing = Math.abs((yTicks[i] ?? 0) - (yTicks[i - 1] ?? 0))
      if (spacing > 0) minStep = Math.min(minStep, spacing)
    }
    if (!Number.isFinite(minStep)) minStep = Math.abs(yMax - yMin) || 1
    const decimals = tickDecimals(minStep)

    // 3. Left margin from the LONGEST tick label across every tick — not
    // the max value, whose label is often shorter than the bottom one's.
    const longest = Math.max(...yTicks.map((value) => tick(value, decimals).length), 1)

    const marginTop = 8
    const marginBottom = 22
    const marginLeft = Math.min(120, Math.max(40, Math.ceil(longest * 6.5) + 12))
    const marginRight = 8

    const plotW = width - marginLeft - marginRight
    const plotH = height - marginTop - marginBottom
    if (plotW <= 10 || plotH <= 10) return null

    const yScale =
      scale === 'log'
        ? scaleLog(yMin, yMax, marginTop + plotH, marginTop)
        : scaleLinear(yMin, yMax, marginTop + plotH, marginTop)
    const xScale = scaleLinear(minT, maxT === minT ? minT + 1 : maxT, marginLeft, marginLeft + plotW)

    // 4. X labels: clamp by each label's own estimated half-width (a date
    // like "24 déc. 2026" is ~70px wide at 11px ≈ 5.5px/char) and drop any
    // label whose box would overlap the previous kept one.
    const halfWidth = (text: string) => (text.length * 5.5) / 2
    const xTickLabels: { half: number; text: string; time: number; x: number }[] = []
    let lastRight = Number.NEGATIVE_INFINITY
    for (const time of timeTickTimestamps(minT, maxT, Math.max(2, Math.floor(plotW / 90)))) {
      const text = formatDateTick(new Date(time).toISOString())
      const half = halfWidth(text)
      const rawX = xScale(time)
      const x = Math.min(Math.max(rawX, marginLeft + half), width - marginRight - half)
      if (x - half < lastRight + 8) continue
      lastRight = x + half
      xTickLabels.push({ half, text, time, x })
    }

    const seriesPaths = series.map((s) => {
      const xs = points.map((_, i) => xScale(times[i] ?? 0))
      const ys = points.map((point) => {
        const value = point.values[s.key]
        if (value == null || !Number.isFinite(value)) return null
        if (scale === 'log' && value <= 0) return null
        return yScale(value)
      })
      return { ...buildSeriesPath(xs, ys, marginTop + plotH, connectNulls), series: s }
    })

    return {
      decimals,
      marginBottom,
      marginLeft,
      marginRight,
      marginTop,
      plotH,
      plotW,
      seriesPaths,
      times,
      xScale,
      xTickLabels,
      yScale,
      yTicks,
    }
  }, [width, points, series, scale, connectNulls, height, tick, formatDateTick])

  const updateHover = (clientX: number, clientY: number, element: HTMLDivElement) => {
    if (!model) return
    const rect = element.getBoundingClientRect()
    const x = clientX - rect.left
    const y = clientY - rect.top
    if (x < model.marginLeft || x > width - model.marginRight) {
      setHover(null)
      return
    }
    const xs = model.times.map((time) => model.xScale(time))
    const index = nearestIndex(xs, x)
    if (index < 0) return
    setHover({ index, x: xs[index] ?? x, y })
  }

  const hoverPoint = hover ? points[hover.index] : null
  const decimals = model?.decimals ?? 0

  return (
    <div className={cn('w-full select-none', className)}>
      <div
        aria-label={label}
        className="relative w-full"
        onPointerDown={(event) => updateHover(event.clientX, event.clientY, event.currentTarget)}
        onPointerLeave={() => setHover(null)}
        onPointerMove={(event) => {
          if (event.pointerType === 'mouse' || event.buttons > 0)
            updateHover(event.clientX, event.clientY, event.currentTarget)
        }}
        ref={ref}
        role="img"
        style={{ height, touchAction: 'pan-y' }}
      >
        {model ? (
          <svg aria-hidden="true" className="block" height={height} width={width}>
            <defs>
              {series
                .filter((s) => s.fill)
                .map((s) => (
                  <linearGradient id={`uic${gradientId}${s.key}`} key={s.key} x1="0" x2="0" y1="0" y2="1">
                    <stop offset="0%" stopColor={s.color} stopOpacity={0.3} />
                    <stop offset="100%" stopColor={s.color} stopOpacity={0.04} />
                  </linearGradient>
                ))}
            </defs>
            {/* dashed horizontal grid */}
            {model.yTicks.map((value) => (
              <line
                className="stroke-muted"
                key={`grid-${value}`}
                strokeDasharray="3 3"
                x1={model.marginLeft}
                x2={width - model.marginRight}
                y1={model.yScale(value)}
                y2={model.yScale(value)}
              />
            ))}
            {/* y tick labels */}
            {model.yTicks.map((value) => (
              <text
                className="fill-muted-foreground"
                fontSize={11}
                key={`yt-${value}`}
                textAnchor="end"
                x={model.marginLeft - 6}
                y={model.yScale(value) + 4}
              >
                {tick(value, decimals)}
              </text>
            ))}
            {/* x tick labels, pre-clamped and de-collided in the model */}
            {model.xTickLabels.map((tickLabel) => (
              <text
                className="fill-muted-foreground"
                fontSize={11}
                key={`xt-${tickLabel.time}`}
                textAnchor="middle"
                x={tickLabel.x}
                y={height - 4}
              >
                {tickLabel.text}
              </text>
            ))}
            {/* areas then lines */}
            {model.seriesPaths.map(({ area, series: s }) =>
              s.fill && area ? (
                <path d={area} fill={`url(#uic${gradientId}${s.key})`} key={`area-${s.key}`} stroke="none" />
              ) : null,
            )}
            {model.seriesPaths.map(({ line, series: s }) =>
              line ? <path d={line} fill="none" key={`line-${s.key}`} stroke={s.color} strokeWidth={2} /> : null,
            )}
            {/* hover cursor */}
            {hover ? (
              <line
                className="stroke-muted-foreground"
                key="cursor"
                opacity={0.5}
                x1={hover.x}
                x2={hover.x}
                y1={model.marginTop}
                y2={model.marginTop + model.plotH}
              />
            ) : null}
          </svg>
        ) : null}
        {hover && hoverPoint && model ? (
          <div
            className="pointer-events-none absolute z-10 rounded-md border px-2 py-1 text-xs shadow-md"
            style={{
              background: 'var(--popover)',
              borderColor: 'var(--border)',
              color: 'var(--popover-foreground)',
              left: Math.min(Math.max(hover.x + 10, 4), width - 150),
              top: Math.min(Math.max(hover.y - 10, 4), height - 70),
            }}
          >
            <div className="mb-0.5 whitespace-nowrap">{formatDate(hoverPoint.date)}</div>
            {series.map((s) => {
              const value = hoverPoint.values[s.key]
              return (
                <div className="flex items-center gap-1 whitespace-nowrap" key={s.key}>
                  <span className="inline-block size-2 rounded-full" style={{ background: s.color }} />
                  <span>
                    {s.label} : {value != null && Number.isFinite(value) ? formatValue(value, decimals) : '—'}
                  </span>
                </div>
              )
            })}
          </div>
        ) : null}
      </div>
      {showLegend && series.length > 1 ? (
        <div className="mt-1 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs">
          {series.map((s) => (
            <span className="inline-flex items-center gap-1.5" key={s.key}>
              <span className="inline-block h-0.5 w-4 rounded" style={{ background: s.color }} />
              <span style={{ color: s.color }}>{s.label}</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}
