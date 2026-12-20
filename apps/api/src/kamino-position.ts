// Kamino obligation position reading for custodial backing valuation.
//
// Kamino deposits never materialize as tokens in the depositor's wallet:
// the collateral (kToken) units stay inside the obligation account. The
// backing valuation therefore cannot use ATA balances — it reads the
// obligation state through the public Kamino API, exactly like the
// proven Dashboard integration:
//
//   GET /kamino-market/{market}/users/{wallet}/obligations
//     → state.deposits[].depositedAmount (kToken base units, decimal string)
//   GET /kamino-market/{market}/reserves/{reserve}/metrics/history
//     → history[last].metrics.exchangeRate (kToken per underlying unit)
//
// Value in backing (USDG) base units = depositedAmount / exchangeRate.
// The exchange rate snapshot can lag the live rate by hours — a
// second-order effect that cancels between mint and redeem pricing since
// both sides read the same rate.
import type { Address } from '@solana/kit'

const KAMINO_API = () => process.env['KAMINO_API'] ?? 'https://api.kamino.finance'
const FETCH_TIMEOUT_MS = 10_000

// cspell:ignore Sf
interface ObligationDeposit {
  depositReserve?: string
  depositedAmount?: string
}

interface Obligation {
  state?: { deposits?: ObligationDeposit[] }
}

// Pure: total kToken base units deposited in `reserve` across every
// obligation of the wallet. Padding slots carry the system-address reserve
// and zero amounts — they are skipped, never summed.
export function parseDepositedUnits(obligations: unknown, reserve: string): bigint {
  if (!Array.isArray(obligations)) return 0n
  let total = 0n
  for (const obligation of obligations as Obligation[]) {
    for (const deposit of obligation?.state?.deposits ?? []) {
      if (deposit?.depositReserve !== reserve) continue
      const raw = deposit.depositedAmount
      if (!raw) continue
      // The API emits a decimal integer string. Anything else is a contract
      // drift — fail closed rather than silently misprice the backing.
      if (!/^\d+$/.test(raw)) throw new Error(`kamino depositedAmount is not an integer string: ${raw.slice(0, 40)}`)
      const units = BigInt(raw)
      if (units > 0n) total += units
    }
  }
  return total
}

// Pure: latest exchange rate (kToken per backing unit) from the metrics
// history. Throws when the series is empty or malformed — a missing rate
// must never silently value the position at zero or infinity.
export function parseExchangeRate(metricsHistory: unknown): number {
  const history = (metricsHistory as { history?: unknown[] })?.history
  if (!Array.isArray(history) || history.length === 0) throw new Error('kamino metrics history is empty')
  const last = history[history.length - 1] as { metrics?: { exchangeRate?: unknown } }
  const rate = Number(last?.metrics?.exchangeRate)
  if (!Number.isFinite(rate) || rate <= 0) throw new Error('kamino exchange rate is missing or invalid')
  return rate
}

// Pure: backing base units held by a position of `kTokenUnits` at `rate`
// kTokens per backing unit. Exact integer math, floored — the undervaluation
// is at most one base unit and always on the conservative side for the
// backing monitor.
export function backingUnitsForPosition(kTokenUnits: bigint, rate: number): bigint {
  const rateScaled = BigInt(Math.round(rate * 1e9))
  if (rateScaled <= 0n) throw new Error('exchange rate too small to scale')
  return (kTokenUnits * 1_000_000_000n) / rateScaled
}

async function kget(path: string): Promise<unknown> {
  const response = await fetch(`${KAMINO_API()}${path}`, {
    headers: { 'user-agent': 'fims-wallet/1.0' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`kamino ${path} → HTTP ${response.status}`)
  return response.json()
}

// kToken base units `wallet` has deposited in `reserve` inside `market`.
export async function fetchDepositedUnits(wallet: Address, market: string, reserve: string): Promise<bigint> {
  const body = await kget(`/kamino-market/${market}/users/${wallet}/obligations`)
  return parseDepositedUnits(body, reserve)
}

// Latest collateral-per-backing exchange rate for the reserve.
export async function fetchExchangeRate(market: string, reserve: string): Promise<number> {
  const body = await kget(`/kamino-market/${market}/reserves/${reserve}/metrics/history`)
  return parseExchangeRate(body)
}

// Backing (USDG) base units the wallet's position in this reserve is worth.
// The two reads are independent endpoints — a partial failure throws, it
// never reports a half-computed position.
export async function kaminoPositionBackingUnits(wallet: Address, market: string, reserve: string): Promise<bigint> {
  const [deposited, rate] = await Promise.all([
    fetchDepositedUnits(wallet, market, reserve),
    fetchExchangeRate(market, reserve),
  ])
  return backingUnitsForPosition(deposited, rate)
}
