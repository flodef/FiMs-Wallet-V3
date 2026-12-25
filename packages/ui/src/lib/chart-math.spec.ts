// cspell:ignore oclock
import { describe, expect, it } from 'vitest'
import {
  buildSeriesPath,
  donutAngles,
  donutSliceArc,
  logTicks,
  nearestIndex,
  niceTicks,
  scaleLinear,
  scaleLog,
  tickDecimals,
  timeTickTimestamps,
} from './chart-math.ts'

describe('donut-slice-arc', () => {
  describe('expected behavior', () => {
    it('should draw a quarter slice starting at 12 oclock clockwise', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result = donutSliceArc(80, 80, 52.8, 80, 0, Math.PI / 2)

      // ASSERT — starts at the top (x=center, y<center) and ends at the right
      expect(result.path).toMatch(/^M 80 13\.6/)
      expect(result.path).toContain('146.4 80')
    })

    it('should render a 100 percent slice as a full ring of two half arcs', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT
      const result = donutSliceArc(80, 80, 52.8, 80, 0, Math.PI * 2)

      // ASSERT — two arc commands, ending where it started
      expect((result.path.match(/A /g) ?? []).length).toBe(2)
      expect(result.path.split(' ').at(-2)).toBe('80')
      expect(result.path.split(' ').at(-1)).toBe('13.6')
    })

    it('should return an empty path for a zero-width slice', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result1 = donutSliceArc(80, 80, 52.8, 80, 1, 1)
      const result2 = donutSliceArc(80, 80, 90, 80, 0, 1)

      // ASSERT
      expect(result1.path).toBe('')
      expect(result2.path).toBe('')
    })
  })
})

describe('donut-angles', () => {
  describe('expected behavior', () => {
    it('should distribute angles proportionally from 12 oclock', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT
      const result = donutAngles([3, 1])

      // ASSERT
      expect(result.length).toBe(2)
      expect(result[0]?.startAngle).toBe(0)
      expect(result[0]?.endAngle).toBeCloseTo((Math.PI * 2 * 3) / 4, 5)
    })

    it('should truncate the sweep with progress and return nothing for a zero total', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT
      const result1 = donutAngles([1], 0.5)
      const result2 = donutAngles([0, 0])
      const result3 = donutAngles([])

      // ASSERT
      expect(result1[0]?.endAngle).toBeCloseTo(Math.PI, 5)
      expect(result2).toEqual([])
      expect(result3).toEqual([])
    })
  })
})

describe('nice-ticks', () => {
  describe('expected behavior', () => {
    it('should produce round 1-2-5 ticks covering the domain', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT
      const result = niceTicks(0, 830, 4)

      // ASSERT
      expect(result.min).toBeLessThanOrEqual(0)
      expect(result.max).toBeGreaterThanOrEqual(830)
      expect(result.ticks).toEqual([0, 200, 400, 600, 800, 1000])
    })

    it('should handle all-equal values without collapsing', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result = niceTicks(5, 5)

      // ASSERT
      expect(result.ticks.length).toBeGreaterThan(1)
      expect(result.min).toBeLessThan(result.max)
    })

    it('should handle inverted and fractional bounds', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result1 = niceTicks(10, 2)
      const result2 = niceTicks(0.1, 0.4)

      // ASSERT
      expect(result1.min).toBeLessThanOrEqual(2)
      expect(result2.ticks.every((tick) => Number.isFinite(tick))).toBe(true)
    })
  })
})

describe('log-ticks', () => {
  describe('expected behavior', () => {
    it('should keep the exact data extent with 1/2/5 decades ticks inside it', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT
      const result = logTicks(2, 300)

      // ASSERT
      expect(result.ticks).toEqual([2, 5, 10, 20, 50, 100, 200])
      expect(result.min).toBe(2)
      expect(result.max).toBe(300)
    })

    it('should not squash a sub-decade range into powers of ten (rebased 80-130 case)', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT
      const result = logTicks(80, 130)

      // ASSERT
      expect(result.ticks.length).toBeGreaterThanOrEqual(2)
      expect(result.min).toBe(80)
      expect(result.max).toBe(130)
    })

    it('should fall back to round linear ticks when no 1/2/5 tick fits the extent', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result = logTicks(81, 89)

      // ASSERT
      expect(result.ticks.length).toBeGreaterThanOrEqual(2)
      expect(result.ticks.every((tick) => tick >= 81 && tick <= 89)).toBe(true)
    })

    it('should survive a zero or negative input without throwing', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result = logTicks(0, 50)

      // ASSERT
      expect(result.min).toBeGreaterThan(0)
      expect(result.ticks.every((tick) => tick > 0)).toBe(true)
    })
  })
})

describe('scales', () => {
  describe('expected behavior', () => {
    it('should map linearly and logarithmically', () => {
      // ARRANGE
      expect.assertions(3)
      const linear = scaleLinear(0, 100, 0, 200)
      const log = scaleLog(1, 100, 0, 200)

      // ACT
      const result1 = linear(50)
      const result2 = log(10)
      const result3 = log(1)

      // ASSERT
      expect(result1).toBe(100)
      expect(result2).toBeCloseTo(100, 5)
      expect(result3).toBeCloseTo(0, 5)
    })
  })
})

describe('build-series-path', () => {
  describe('expected behavior', () => {
    it('should break the line at nulls unless connectNulls', () => {
      // ARRANGE
      expect.assertions(2)
      const xs = [0, 10, 20, 30]
      const ys = [5, null, 7, 8]

      // ACT
      const result1 = buildSeriesPath(xs, ys, 100, false)
      const result2 = buildSeriesPath(xs, ys, 100, true)

      // ASSERT — broken: two segments (2 M commands); connected: one
      expect((result1.line.match(/M /g) ?? []).length).toBe(2)
      expect((result2.line.match(/M /g) ?? []).length).toBe(1)
    })

    it('should return empty paths for zero or one point', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT
      const result1 = buildSeriesPath([], [], 100)
      const result2 = buildSeriesPath([5], [5], 100)

      // ASSERT
      expect(result1.line).toBe('')
      expect(result2.area).toBe('')
      expect(result2.line).toContain('M')
    })
  })
})

describe('nearest-index', () => {
  describe('expected behavior', () => {
    it('should find the closest x and -1 for empty input', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result1 = nearestIndex([10, 20, 30], 24)
      const result2 = nearestIndex([], 5)

      // ASSERT
      expect(result1).toBe(1)
      expect(result2).toBe(-1)
    })
  })
})

describe('time-tick-timestamps', () => {
  describe('expected behavior', () => {
    it('should space ticks on real time inside the domain', () => {
      // ARRANGE
      expect.assertions(3)
      const min = Date.parse('2019-08-01T00:00:00Z')
      const max = Date.parse('2026-12-01T00:00:00Z')

      // ACT
      const result = timeTickTimestamps(min, max, 4)

      // ASSERT
      expect(result.length).toBeLessThanOrEqual(6)
      expect(result.every((tick) => tick >= min && tick <= max)).toBe(true)
      expect(result.length).toBeGreaterThan(1)
    })

    it('should not collapse on a single instant', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = timeTickTimestamps(1000, 1000, 4)

      // ASSERT
      expect(result).toEqual([1000])
    })
  })
})

describe('tick-decimals', () => {
  describe('expected behavior', () => {
    it('should yield enough decimals to distinguish FiMs price ticks (1.1947-1.1951)', () => {
      // ARRANGE
      expect.assertions(3)
      const { ticks } = niceTicks(1.1947, 1.1951, 4)
      const step = (ticks[1] ?? 0) - (ticks[0] ?? 0)

      // ACT
      const result = tickDecimals(step)
      const labels = ticks.map((tick) => tick.toFixed(Math.max(2, result)))

      // ASSERT
      expect(result).toBeGreaterThanOrEqual(3)
      expect(new Set(labels).size).toBe(labels.length)
      expect(labels.length).toBeGreaterThanOrEqual(2)
    })

    it('should be zero for large steps', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result1 = tickDecimals(200)
      const result2 = tickDecimals(0.5)

      // ASSERT
      expect(result1).toBe(0)
      expect(result2).toBe(1)
    })
  })
})
