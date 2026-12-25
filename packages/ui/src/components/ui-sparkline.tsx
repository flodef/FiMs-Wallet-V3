// cspell:ignore sparkline
import { cn } from '@workspace/ui/lib/utils'
import { useId, useMemo } from 'react'
import { useMeasure } from '../hooks/use-measure.ts'
import { buildSeriesPath, scaleLinear } from '../lib/chart-math.ts'

/** Miniature line+area chart — no axes, no interaction. Used as a teaser in
 * collapsed section headers. */
export function UiSparkline({
  className,
  color,
  height = 40,
  points,
}: {
  className?: string
  color: string
  height?: number
  points: (null | number)[]
}) {
  const { ref, width } = useMeasure<HTMLDivElement>()
  const gradientId = useId().replace(/[^a-zA-Z0-9]/g, '')

  const paths = useMemo(() => {
    if (width <= 0 || points.length < 2) return null
    const known = points.filter((p): p is number => p != null && Number.isFinite(p))
    if (known.length < 2) return null
    const min = Math.min(...known)
    const max = Math.max(...known)
    const pad = 2
    const xs = points.map((_, i) => scaleLinear(0, points.length - 1, pad, width - pad)(i))
    const ys = points.map((p) =>
      p == null ? null : scaleLinear(min, max === min ? min + 1 : max, height - pad, pad)(p),
    )
    return buildSeriesPath(xs, ys, height - pad, true)
  }, [width, points, height])

  return (
    <div className={cn('w-full', className)} ref={ref} style={{ height }}>
      {paths ? (
        <svg aria-hidden="true" className="block" height={height} width={width}>
          <defs>
            <linearGradient id={`spark${gradientId}`} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.3} />
              <stop offset="100%" stopColor={color} stopOpacity={0.05} />
            </linearGradient>
          </defs>
          {paths.area ? <path d={paths.area} fill={`url(#spark${gradientId})`} stroke="none" /> : null}
          {paths.line ? <path d={paths.line} fill="none" stroke={color} strokeWidth={1.5} /> : null}
        </svg>
      ) : null}
    </div>
  )
}
