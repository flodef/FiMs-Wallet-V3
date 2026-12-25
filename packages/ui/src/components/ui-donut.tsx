import { cn } from '@workspace/ui/lib/utils'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { donutAngles, donutSliceArc } from '../lib/chart-math.ts'

export interface UiDonutSlice {
  color: string
  key: string
  value: number
}

const TAU = Math.PI * 2

/** Hand-written SVG donut — v1 geometry: the ring starts at 12 o'clock and
 * sweeps clockwise, inner radius 66% of the outer one. Slices are thick
 * stroked arcs with 1px background-colored separators.
 *
 * Clicking uses angular hit-testing on the whole SVG rather than per-slice
 * DOM targets, so even a sub-degree sliver receives its clicks exactly.
 * The ring draws itself clockwise over 1s ease-out on mount; reduced-motion
 * users get the final state immediately. */
export function UiDonut({
  animate = true,
  center,
  className,
  label = 'donut chart',
  onSelect,
  selectedKey,
  size = 160,
  slices,
}: {
  animate?: boolean
  center?: ReactNode
  className?: string
  label?: string
  onSelect?: ((key: string) => void) | undefined
  selectedKey?: null | string
  size?: number
  slices: UiDonutSlice[]
}) {
  const [progress, setProgress] = useState(animate ? 0 : 1)

  useEffect(() => {
    if (!animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setProgress(1)
      return
    }
    let frame = 0
    const start = performance.now()
    const tick = (now: number) => {
      const elapsed = Math.min(1, (now - start) / 1000)
      // ease-out cubic
      setProgress(1 - (1 - elapsed) ** 3)
      if (elapsed < 1) frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [animate])

  const outerRadius = size / 2
  const innerRadius = outerRadius * 0.66
  const cx = size / 2
  const cy = size / 2

  const arcs = useMemo(
    () =>
      donutAngles(
        slices.map((slice) => slice.value),
        progress,
      ).map((span) => ({
        ...donutSliceArc(cx, cy, innerRadius, outerRadius, span.startAngle, span.endAngle),
        index: span.index,
      })),
    [slices, progress, cx, cy, innerRadius, outerRadius],
  )

  const svgRef = useRef<SVGSVGElement | null>(null)
  const handleClick = (event: React.MouseEvent<SVGSVGElement>) => {
    if (!onSelect) return
    const svg = svgRef.current
    if (!svg) return
    const rect = svg.getBoundingClientRect()
    const x = event.clientX - rect.left - size / 2
    const y = event.clientY - rect.top - size / 2
    const radius = Math.hypot(x, y)
    if (radius < innerRadius || radius > outerRadius) return
    // angle from 12 o'clock, clockwise
    let angle = Math.atan2(x, -y)
    if (angle < 0) angle += TAU
    const total = slices.reduce((sum, slice) => sum + Math.max(0, slice.value), 0)
    if (total <= 0) return
    let acc = 0
    for (const slice of slices) {
      const span = (Math.max(0, slice.value) / total) * TAU
      if (angle >= acc && angle < acc + span) {
        onSelect(slice.key)
        return
      }
      acc += span
    }
    // Rounding edge: the exact end of the ring belongs to the last slice.
    const last = slices[slices.length - 1]
    if (last) onSelect(last.key)
  }

  return (
    <div className={cn('relative', className)} style={{ height: size, width: size }}>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: slice selection is pointer-only by design — keyboard users select the same assets through the row buttons, which mirror the selection */}
      <svg
        aria-label={label}
        className="block outline-none"
        height={size}
        onClick={handleClick}
        ref={svgRef}
        role="img"
        style={{ touchAction: 'manipulation' }}
        width={size}
      >
        {arcs.map((arc) => {
          const slice = slices[arc.index]
          if (!slice || !arc.path) return null
          const dimmed = selectedKey != null && selectedKey !== slice.key
          return (
            <path
              className={onSelect ? 'cursor-pointer' : undefined}
              d={arc.path}
              fill="none"
              key={slice.key}
              opacity={dimmed ? 0.3 : 1}
              stroke={slice.color}
              strokeWidth={arc.strokeWidth}
            />
          )
        })}
        {/* 1px background-colored separators between slices. */}
        {progress >= 1 &&
          donutAngles(slices.map((slice) => slice.value)).flatMap((span) => {
            // With several slices the ring boundary at 12 o'clock is a
            // separator too — the first slice does not start mid-ring.
            const isRingStart = span.startAngle === 0
            if (isRingStart && slices.length < 2) return []
            const angle = span.startAngle
            const x1 = cx + innerRadius * Math.sin(angle)
            const y1 = cy - innerRadius * Math.cos(angle)
            const x2 = cx + outerRadius * Math.sin(angle)
            const y2 = cy - outerRadius * Math.cos(angle)
            return [
              <line
                key={`sep-${span.index}`}
                stroke="var(--background)"
                strokeWidth={1}
                x1={x1}
                x2={x2}
                y1={y1}
                y2={y2}
              />,
            ]
          })}
      </svg>
      {center ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">{center}</div>
      ) : null}
    </div>
  )
}
