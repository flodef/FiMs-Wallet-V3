import { formatDateTime as formatLocaleDateTime, formatMoney, formatNumber } from '@workspace/i18n/format'

// Every formatter follows the language chosen in Settings (formatLocale) —
// no hardcoded 'fr-FR' / 'en-US'.

export type FimsCurrency = 'EUR' | 'SOL' | 'USD'

// Units per 1 EUR: e.g. rates.usd = 1.09, rates.sol = 1 / solPriceEur.
export interface FimsCurrencyRates {
  sol: number
  usd: number
}

export const DEFAULT_RATES: FimsCurrencyRates = { sol: 0, usd: 1 }

export function formatCurrency(
  value: number,
  currency: FimsCurrency = 'EUR',
  rates: FimsCurrencyRates = DEFAULT_RATES,
) {
  // SOL is not an ISO 4217 code — formatted manually.
  if (currency === 'SOL') {
    return rates.sol > 0 ? `${formatNumber(value * rates.sol, { maximumFractionDigits: 4 })} SOL` : '—'
  }
  return formatMoney(currency === 'USD' ? value * rates.usd : value, currency)
}

export function formatPercent(value: number) {
  return formatNumber(value, { maximumFractionDigits: 1, style: 'percent' })
}

/** v1 getPrecision: decimals needed to represent a small value faithfully,
 * trailing zeros trimmed — >= 10 clamps to 2, exact integers to 0. */
export function getPrecision(value: number, maxDecimals = 5): number {
  const absNum = Math.abs(value)
  if (absNum >= 10) return Math.min(maxDecimals, 2)
  if (absNum === 0) return 0
  const log10 = Math.floor(Math.log10(absNum))
  const initialPrecision = log10 <= 0 ? Math.abs(log10) + (log10 === 0 ? 3 : 2) : 2
  const numStr = absNum.toFixed(initialPrecision)
  const trimmedNumStr = numStr.replace(/0*$/, '')
  const precision = trimmedNumStr.includes('.') ? trimmedNumStr.length - trimmedNumStr.indexOf('.') - 1 : 0
  return Math.min(precision, maxDecimals)
}

/** Currency formatting with v1 getPrecision decimals: small prices keep
 * their significant digits (1,195 €), large ones clamp to 2. */
export function formatPreciseCurrency(
  value: number,
  currency: FimsCurrency = 'EUR',
  rates: FimsCurrencyRates = DEFAULT_RATES,
  minPrecision = 0,
) {
  if (currency === 'SOL') {
    return rates.sol > 0
      ? `${formatNumber(value * rates.sol, {
          maximumFractionDigits: Math.max(getPrecision(value * rates.sol), minPrecision),
          minimumFractionDigits: Math.max(getPrecision(value * rates.sol), minPrecision),
        })} SOL`
      : '—'
  }
  const converted = currency === 'USD' ? value * rates.usd : value
  const precision = Math.max(getPrecision(converted), minPrecision)
  return formatMoney(converted, currency === 'USD' ? 'USD' : 'EUR', {
    maximumFractionDigits: precision,
    minimumFractionDigits: precision,
  })
}

/** v1 toShortCurrency: compact axis amounts with K/M/B suffixes, at most
 * `maxDecimals` decimals, in the user's display currency. */
export function formatShortCurrency(
  value: number,
  currency: FimsCurrency = 'EUR',
  rates: FimsCurrencyRates = DEFAULT_RATES,
  maxDecimals = 1,
): string {
  const converted = currency === 'USD' ? value * rates.usd : currency === 'SOL' ? value * rates.sol : value
  const magnitude = Math.abs(converted)
  const [divisor, suffix] =
    magnitude >= 1_000_000_000
      ? [1_000_000_000, 'B']
      : magnitude >= 1_000_000
        ? [1_000_000, 'M']
        : magnitude >= 1_000
          ? [1_000, 'K']
          : [1, '']
  const scaled = converted / divisor
  const formatScaled = (curr: 'EUR' | 'USD') =>
    formatMoney(scaled, curr, { maximumFractionDigits: maxDecimals, minimumFractionDigits: 0 })
  const formatted =
    currency === 'SOL'
      ? `${formatNumber(scaled, { maximumFractionDigits: maxDecimals })} SOL`
      : formatScaled(currency === 'USD' ? 'USD' : 'EUR')
  if (!suffix) return formatted
  // Suffix placement: before a trailing currency sign (123K €), after a
  // leading one ($123K) — same rule as v1.
  if (/^\D/.test(formatted)) return `${formatted}${suffix}`
  const match = /^(.*?\d)(\s*\D+)$/.exec(formatted)
  if (match) return `${match[1]}${suffix}${match[2]?.trim() ?? ''}`
  return `${formatted}${suffix}`
}

export function formatDate(iso: string) {
  return formatLocaleDateTime(iso, { day: 'numeric', month: 'short', year: 'numeric' })
}

export function formatDateTime(iso: string) {
  return formatLocaleDateTime(iso, { day: 'numeric', hour: '2-digit', minute: '2-digit', month: 'short' })
}
