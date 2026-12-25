import type { PricePoint } from './fims-performance.ts'

// v1 token periods: the price feed is daily, so a "day" window is the last
// two points, a year is the whole series.
export const FIMS_TOKEN_PERIODS = [
  { key: 'day', points: 2 },
  { key: 'week', points: 8 },
  { key: 'month', points: 31 },
  { key: 'quarter', points: 92 },
  { key: 'year', points: Number.POSITIVE_INFINITY },
] as const
export type FimsTokenPeriodKey = (typeof FIMS_TOKEN_PERIODS)[number]['key']

export function sliceFimsTokenPeriod(points: PricePoint[], period: FimsTokenPeriodKey): PricePoint[] {
  const count = FIMS_TOKEN_PERIODS.find((item) => item.key === period)?.points ?? 31
  return points.slice(-count)
}

export function fimsTokenPeriodRising(points: PricePoint[]): boolean {
  return points.length > 1 && (points.at(-1)?.price ?? 0) >= (points[0]?.price ?? 0)
}

// v1 risk bands for a volatility score in [0, 1].
export const FIMS_RISK_BANDS: {
  label: 'riskHigh' | 'riskLow' | 'riskMedium' | 'riskVeryHigh' | 'riskVeryLow'
  max: number
}[] = [
  { label: 'riskVeryLow', max: 0.2 },
  { label: 'riskLow', max: 0.4 },
  { label: 'riskMedium', max: 0.6 },
  { label: 'riskHigh', max: 0.8 },
  { label: 'riskVeryHigh', max: 1.01 },
]

export function fimsRiskBand(volatility: number) {
  return FIMS_RISK_BANDS.find((band) => volatility < band.max) ?? FIMS_RISK_BANDS[FIMS_RISK_BANDS.length - 1]
}
