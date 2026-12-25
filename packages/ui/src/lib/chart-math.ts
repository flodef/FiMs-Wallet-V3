// cspell:ignore sparkline
// Pure math for the hand-written charts (ui-donut, ui-line-chart,
// ui-sparkline). No DOM, no React — unit-tested in isolation.

const TAU = Math.PI * 2

const round2 = (value: number) => Math.round(value * 100) / 100

/** Ring segment geometry: returns the mid-radius arc path plus the stroke
 * width, since donut slices are drawn as thick stroked arcs. Angles in
 * RADIANS, 0 at 12 o'clock, clockwise. A full turn is drawn as two half arcs
 * because a single SVG arc command cannot represent a degenerate circle. */
export function donutSliceArc(
  cx: number,
  cy: number,
  innerRadius: number,
  outerRadius: number,
  startAngle: number,
  endAngle: number,
): { path: string; strokeWidth: number } {
  const span = Math.min(endAngle - startAngle, TAU)
  if (span <= 0 || outerRadius <= 0 || innerRadius < 0 || innerRadius >= outerRadius) {
    return { path: '', strokeWidth: 0 }
  }
  const mid = (innerRadius + outerRadius) / 2
  const point = (angle: number) => {
    const x = cx + mid * Math.sin(angle)
    const y = cy - mid * Math.cos(angle)
    return `${round2(x)} ${round2(y)}`
  }
  if (span >= TAU - 1e-9) {
    // Full ring: two half arcs — a single arc command cannot draw 360°.
    const half = startAngle + Math.PI
    return {
      path: `M ${point(startAngle)} A ${round2(mid)} ${round2(mid)} 0 1 1 ${point(half)} A ${round2(mid)} ${round2(mid)} 0 1 1 ${point(startAngle)}`,
      strokeWidth: outerRadius - innerRadius,
    }
  }
  const largeArc = span > Math.PI ? 1 : 0
  return {
    path: `M ${point(startAngle)} A ${round2(mid)} ${round2(mid)} 0 ${largeArc} 1 ${point(endAngle)}`,
    strokeWidth: outerRadius - innerRadius,
  }
}

/** Angles for a full ring of slices, starting at 12 o'clock clockwise.
 * `progress` in [0,1] truncates the sweep (draw-on animation). Zero/negative
 * values are skipped. */
export function donutAngles(values: number[], progress = 1): { endAngle: number; index: number; startAngle: number }[] {
  const total = values.reduce((sum, value) => sum + Math.max(0, value), 0)
  if (total <= 0) return []
  const sweep = TAU * Math.min(1, Math.max(0, progress))
  const result: { endAngle: number; index: number; startAngle: number }[] = []
  let angle = 0
  values.forEach((value, index) => {
    const span = (Math.max(0, value) / total) * sweep
    if (span > 0) {
      result.push({ endAngle: angle + span, index, startAngle: angle })
    }
    angle += span
  })
  return result
}

/** 1/2/5 nice ticks covering [min, max], extending the domain outward to
 * step boundaries so the ticks are round. Degenerate inputs (equal or
 * inverted bounds, non-finite) fall back to a small sane domain. */
export function niceTicks(min: number, max: number, targetCount = 4): { max: number; min: number; ticks: number[] } {
  let lo = Math.min(min, max)
  let hi = Math.max(min, max)
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    lo = 0
    hi = 1
  }
  if (hi === lo) {
    lo = hi === 0 ? 0 : hi * 0.5
    hi = hi === 0 ? 1 : hi * 1.5
    if (lo === hi) {
      lo = 0
      hi = 1
    }
  }
  const span = hi - lo
  const rawStep = span / Math.max(1, targetCount)
  const magnitude = 10 ** Math.floor(Math.log10(rawStep))
  const normalized = rawStep / magnitude
  const niceFactor =
    normalized >= Math.sqrt(50) ? 10 : normalized >= Math.sqrt(10) ? 5 : normalized >= Math.sqrt(2) ? 2 : 1
  const step = niceFactor * magnitude
  const tickMin = Math.floor(lo / step) * step
  const tickMax = Math.ceil(hi / step) * step
  const ticks: number[] = []
  // Guard against fp noise accumulation in the loop.
  const count = Math.round((tickMax - tickMin) / step)
  for (let i = 0; i <= count && i <= 100; i++) {
    ticks.push(roundToStep(tickMin + i * step, step))
  }
  return { max: tickMax, min: tickMin, ticks }
}

const roundToStep = (value: number, step: number) => {
  const decimals = Math.max(0, -Math.floor(Math.log10(step)))
  return Number(value.toFixed(decimals + 2))
}

/** Ticks for log scales within (0, +inf). Unlike the linear niceTicks the
 * domain stays the exact data extent — snapping to powers of ten squashes
 * series that span less than a decade. Ticks are the 1/2/5×10^n values
 * inside the extent; when the range is too narrow to fit even two of them
 * (under a decade) round linear nice ticks are used instead — they still
 * position correctly on the log scale. Values ≤ 0 can never appear on a
 * log scale: the caller filters them before computing min/max. */
export function logTicks(min: number, max: number): { max: number; min: number; ticks: number[] } {
  const lo = min > 0 && Number.isFinite(min) ? min : 1e-3
  const hi = max > lo && Number.isFinite(max) ? max : lo * 1.01
  const ticks: number[] = []
  const startExp = Math.floor(Math.log10(lo))
  const endExp = Math.ceil(Math.log10(hi))
  for (let exp = startExp; exp <= endExp && ticks.length < 50; exp++) {
    for (const factor of [1, 2, 5]) {
      const value = factor * 10 ** exp
      if (value >= lo && value <= hi) ticks.push(value)
    }
  }
  if (ticks.length >= 2) return { max: hi, min: lo, ticks }
  // Under a decade: fall back to round linear ticks inside the extent.
  const nice = niceTicks(lo, hi, 3).ticks.filter((value) => value >= lo && value <= hi)
  return { max: hi, min: lo, ticks: nice.length >= 2 ? nice : [lo, hi] }
}

/** Decimals needed to distinguish two tick labels spaced by `step`:
 * max(0, -floor(log10(step))) — a step of 0.0005 needs 4 decimals. */
export function tickDecimals(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 0
  return Math.max(0, -Math.floor(Math.log10(step)))
}

/** Linear scale factory. */
export function scaleLinear(domainMin: number, domainMax: number, rangeMin: number, rangeMax: number) {
  const span = domainMax - domainMin || 1
  return (value: number) => rangeMin + ((value - domainMin) / span) * (rangeMax - rangeMin)
}

/** Log10 scale factory — the caller guarantees domainMin > 0. Bounds are
 * compared in the LINEAR domain before the log transform. */
export function scaleLog(domainMin: number, domainMax: number, rangeMin: number, rangeMax: number) {
  const lo = domainMin > 0 ? domainMin : 1e-12
  const hi = domainMax > lo ? domainMax : lo * 10
  const logMin = Math.log10(lo)
  const logMax = Math.log10(hi)
  const span = logMax - logMin || 1
  return (value: number) => rangeMin + ((Math.log10(Math.max(value, 1e-12)) - logMin) / span) * (rangeMax - rangeMin)
}

export interface SeriesSegment {
  area: string
  line: string
}

/** Builds line/area SVG paths for one series. `xs`/`ys` are pixel
 * coordinates; null/undefined ys break the line into separate segments
 * unless connectNulls. `baseline` is the pixel y of the area bottom.
 * Straight segments — no smoothing. */
export function buildSeriesPath(
  xs: number[],
  ys: (null | number | undefined)[],
  baseline: number,
  connectNulls = false,
): SeriesSegment {
  const segments: { x: number; y: number }[][] = []
  let current: { x: number; y: number }[] = []
  xs.forEach((x, i) => {
    const y = ys[i]
    if (y == null || !Number.isFinite(y)) {
      if (current.length) segments.push(current)
      current = []
      if (!connectNulls) return
      return
    }
    current.push({ x, y })
  })
  if (current.length) segments.push(current)
  if (connectNulls) {
    // Rebuild as one continuous line over known points only.
    const known = xs
      .map((x, i) => ({ x, y: ys[i] }))
      .filter((p): p is { x: number; y: number } => p.y != null && Number.isFinite(p.y))
    segments.length = 0
    if (known.length) segments.push(known)
  }
  const lineParts: string[] = []
  const areaParts: string[] = []
  for (const segment of segments) {
    const head = segment[0]
    if (!head) continue
    let part = `M ${round2(head.x)} ${round2(head.y)}`
    for (const point of segment.slice(1)) {
      part += ` L ${round2(point.x)} ${round2(point.y)}`
    }
    lineParts.push(part)
    const tail = segment[segment.length - 1]
    if (tail && segment.length > 1) {
      areaParts.push(`${part} L ${round2(tail.x)} ${round2(baseline)} L ${round2(head.x)} ${round2(baseline)} Z`)
    }
  }
  return { area: areaParts.join(' '), line: lineParts.join(' ') }
}

/** Index of the closest x in a sorted (ascending) pixel array. */
export function nearestIndex(xs: number[], target: number): number {
  if (!xs.length) return -1
  let best = 0
  let bestDist = Math.abs((xs[0] ?? 0) - target)
  for (let i = 1; i < xs.length; i++) {
    const dist = Math.abs((xs[i] ?? 0) - target)
    if (dist < bestDist) {
      best = i
      bestDist = dist
    }
  }
  return best
}

const TIME_STEPS = [
  86_400_000, // day
  7 * 86_400_000, // week
  30 * 86_400_000, // month
  91 * 86_400_000, // quarter
  182 * 86_400_000, // half
  365 * 86_400_000, // year
  2 * 365 * 86_400_000,
  5 * 365 * 86_400_000,
  10 * 365 * 86_400_000,
  25 * 365 * 86_400_000,
]

/** X tick timestamps on real time (dates may be irregularly spaced): picks
 * the smallest ladder step that leaves room for `targetCount` ticks, snapped
 * to step multiples. Always inside [minT, maxT]. */
export function timeTickTimestamps(minT: number, maxT: number, targetCount = 4): number[] {
  if (!Number.isFinite(minT) || !Number.isFinite(maxT) || maxT <= minT) {
    return Number.isFinite(minT) ? [minT] : []
  }
  const span = maxT - minT
  const step =
    TIME_STEPS.find((candidate) => span / candidate <= Math.max(1, targetCount)) ?? TIME_STEPS[TIME_STEPS.length - 1]
  if (!step) return [minT]
  const ticks: number[] = []
  const first = Math.ceil(minT / step) * step
  for (let t = first; t <= maxT && ticks.length < 100; t += step) {
    ticks.push(t)
  }
  if (!ticks.length) ticks.push(minT)
  return ticks
}
