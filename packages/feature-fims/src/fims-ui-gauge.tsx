import { useTranslation } from '@workspace/i18n'
import { formatNumber } from '@workspace/i18n/format'
import { useEffect, useState } from 'react'

// v1 gauge.tsx, ported faithfully: a 220° arc from 160° to 380°, five muted
// segments that light up in color up to the value, a tapered needle and the
// title/subtitle absolutely positioned at the bottom of a square box.
const SIZE = 160
const STROKE = 16
const RADIUS = (SIZE - STROKE) / 2
const CENTER = SIZE / 2
const START_ANGLE = 160
const END_ANGLE = 380
const RANGE = END_ANGLE - START_ANGLE

const SEGMENTS = [
  { color: '#52c41a', end: 0.2, start: 0 },
  { color: '#a0d911', end: 0.4, start: 0.2 },
  { color: '#faad14', end: 0.6, start: 0.4 },
  { color: '#fa8c16', end: 0.8, start: 0.6 },
  { color: '#ff4d4f', end: 1, start: 0.8 },
]

function coordinates(angle: number) {
  const radians = (angle * Math.PI) / 180
  return {
    x: CENTER + RADIUS * Math.cos(radians),
    y: CENTER + RADIUS * Math.sin(radians),
  }
}

function arc(start: number, end: number) {
  const from = coordinates(start)
  const to = coordinates(end)
  const largeArcFlag = end - start <= 180 ? '0' : '1'
  return `M ${from.x} ${from.y} A ${RADIUS} ${RADIUS} 0 ${largeArcFlag} 1 ${to.x} ${to.y}`
}

/** Volatility gauge (0–1) with the v1 five-band risk scale. The box is
 * exactly SIZE px tall so consumers can swap it with a same-sized donut
 * without shifting the layout. */
export function FimsUiGauge({ value }: { value: number }) {
  const { t } = useTranslation('fims')
  const [animatedValue, setAnimatedValue] = useState(0)

  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setAnimatedValue(value)
      return
    }
    // Replay the sweep on every value change: reset, then animate through
    // the needle's CSS transition.
    setAnimatedValue(0)
    const timeout = setTimeout(() => setAnimatedValue(value), 100)
    return () => clearTimeout(timeout)
  }, [value])

  const clamped = Math.min(1, Math.max(0, value))
  const valueAngle = START_ANGLE + RANGE * animatedValue

  const risk =
    clamped >= 0.8
      ? t(($) => $.riskVeryHigh)
      : clamped >= 0.6
        ? t(($) => $.riskHigh)
        : clamped >= 0.4
          ? t(($) => $.riskMedium)
          : clamped >= 0.2
            ? t(($) => $.riskLow)
            : t(($) => $.riskVeryLow)

  return (
    <div className="relative mx-auto aspect-square" style={{ height: SIZE, width: SIZE }}>
      <svg className="h-full w-full" role="img" viewBox={`0 0 ${SIZE} ${SIZE}`}>
        <title>{`${t(($) => $.riskTitle)}: ${Math.round(clamped * 100)}%`}</title>
        {SEGMENTS.map(({ end, start }) => (
          <path
            d={arc(START_ANGLE + RANGE * start, START_ANGLE + RANGE * end)}
            fill="none"
            key={`inactive-${start}`}
            stroke="var(--muted)"
            strokeLinecap="round"
            strokeWidth={STROKE}
          />
        ))}
        {SEGMENTS.map(
          ({ color, end, start }) =>
            animatedValue >= start && (
              <path
                d={arc(START_ANGLE + RANGE * start, START_ANGLE + RANGE * end)}
                fill="none"
                key={`active-${start}`}
                stroke={color}
                strokeLinecap="round"
                strokeWidth={STROKE}
              />
            ),
        )}
        <g className="transition-transform duration-1000" transform={`rotate(${valueAngle} ${CENTER} ${CENTER})`}>
          <circle cx={CENTER} cy={CENTER} fill="var(--foreground)" r="8" />
          <path
            d={`M ${CENTER} ${CENTER - 4} L ${CENTER + RADIUS - STROKE} ${CENTER} L ${CENTER} ${CENTER + 4} Z`}
            fill="var(--foreground)"
          />
        </g>
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-end text-center">
        <div className="font-medium text-sm">
          {t(($) => $.riskTitle)} : {formatNumber(clamped, { maximumFractionDigits: 0, style: 'percent' })}
        </div>
        <div className="font-medium text-sm">
          {t(($) => $.riskShort)} : {risk}
        </div>
      </div>
    </div>
  )
}
