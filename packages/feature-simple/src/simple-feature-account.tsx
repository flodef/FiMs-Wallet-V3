import type { Account } from '@workspace/db/account/account'
import {
  useFimsEndpoint,
  useFimsMember,
  useFimsMemberSummary,
  useFimsSignIn,
  useFimsTokens,
  useFimsTransactions,
} from '@workspace/feature-fims/data-access/use-fims'
import { useFimsCurrency } from '@workspace/feature-fims/data-access/use-fims-currency'
import { computeFimsPositions } from '@workspace/feature-fims/fims-positions'
import { useTranslation } from '@workspace/i18n'
import { formatNumber } from '@workspace/i18n/format'
import { fimsStoredSessionToken } from '@workspace/solana-client/fims-session'
import { Button } from '@workspace/ui/components/button'
import { Skeleton } from '@workspace/ui/components/skeleton'
import { cn } from '@workspace/ui/lib/utils'
import { useMemo } from 'react'
import { useSimpleAccount } from './simple-shell.tsx'
import { SimpleUiAvatar } from './simple-ui-avatar.tsx'
import { SimpleUiTokenIcon } from './simple-ui-token-icon.tsx'

function signedPercent(ratio: number) {
  return `${ratio >= 0 ? '+' : ''}${(ratio * 100).toFixed(1)} %`
}

// Same thresholds as the v1 gauge: portfolio volatility is the value-weighted
// average of the position token volatility values.
function riskLevel(volatility: number): 'high' | 'low' | 'medium' | 'veryHigh' | 'veryLow' {
  if (volatility >= 0.8) return 'veryHigh'
  if (volatility >= 0.6) return 'high'
  if (volatility >= 0.4) return 'medium'
  if (volatility >= 0.2) return 'low'
  return 'veryLow'
}

// Display shape unifying ledger-computed positions (healthy mode: invested
// and pnl known) with sheet fallback positions (degraded mode: units and
// value only — invested/pnl are null and hidden, never zeroed).
interface SimpleAssetPosition {
  currentValue: null | number
  invested: null | number
  pnl: null | number
  symbol: string
  units: number
}

function AssetRow({
  position,
  mint,
  price,
}: {
  mint: null | string
  position: SimpleAssetPosition
  price: null | number
}) {
  const { format } = useFimsCurrency()
  const { t } = useTranslation('simple')
  const pnlPositive = (position.pnl ?? 0) >= 0
  return (
    <div className="flex items-start gap-3 px-4 py-3.5">
      <SimpleUiTokenIcon mint={mint} symbol={position.symbol} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate font-medium">{position.symbol}</span>
        <span className="text-muted-foreground text-sm tabular-nums">{price != null ? format(price) : '—'}</span>
        {position.invested != null && position.pnl != null ? (
          <span className="text-muted-foreground text-sm tabular-nums">
            {t(($) => $.accountInvested)} {format(position.invested)}
            {' · '}
            <span
              className={cn(
                'font-medium',
                pnlPositive ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400',
              )}
            >
              {pnlPositive ? t(($) => $.accountGains) : t(($) => $.accountLoss)} {pnlPositive ? '+' : ''}
              {format(position.pnl)}
            </span>
          </span>
        ) : null}
      </div>
      <div className="flex flex-col items-end gap-0.5">
        <span className="text-muted-foreground text-sm tabular-nums">
          {formatNumber(position.units, { maximumFractionDigits: 4 })} {position.symbol}
        </span>
        <span className="font-semibold tabular-nums">
          {position.currentValue != null ? format(position.currentValue) : '—'}
        </span>
      </div>
    </div>
  )
}

// Empty state: either this wallet really belongs to no member, or it belongs
// to a PRIVATE member and anonymous reads cannot prove it. The sign-in button
// covers the second case — one explicit signature, then everything refetches.
function SimpleAccountEmpty({ account }: { account: Account }) {
  const { t } = useTranslation('simple')
  const apiEndpoint = useFimsEndpoint()
  const signIn = useFimsSignIn(account)
  const hasToken = !!fimsStoredSessionToken(apiEndpoint, account.publicKey)
  return (
    <div className="flex flex-col items-center gap-4 pt-10 text-center">
      <p className="text-muted-foreground">{t(($) => $.accountEmpty)}</p>
      {hasToken ? null : (
        <div className="flex flex-col items-center gap-2 rounded-2xl border border-border bg-card p-4">
          <p className="text-muted-foreground text-sm">{t(($) => $.accountSignInBody)}</p>
          <Button disabled={signIn.isPending} onClick={() => signIn.mutate()} type="button">
            {signIn.isPending ? t(($) => $.accountSignInPending) : t(($) => $.accountSignInAction)}
          </Button>
        </div>
      )}
    </div>
  )
}

// Beginner "Mon Compte" — v1 parity: identity header, total + yield, invested
// / gains / volatility / risk lines, then the per-asset list with logo, price,
// invested, gains, units and value.
export function SimpleFeatureAccount() {
  const account = useSimpleAccount()
  const { t } = useTranslation('simple')
  const { format } = useFimsCurrency()
  const memberQuery = useFimsMember(account.publicKey, account)
  const member = memberQuery.member
  const summary = useFimsMemberSummary(member?.id, account)
  const tokens = useFimsTokens()
  const transactions = useFimsTransactions(member ? { userId: member.id } : undefined, account, !!member)

  // Ledger positions are the truth when they load (per-asset invested/pnl).
  // While they are unavailable — degraded database mode errors the
  // transactions endpoint — the member summary still carries sheet-derived
  // positions: same units and values, no cost basis. Never merge the two.
  const positions: SimpleAssetPosition[] = useMemo(() => {
    if (transactions.data) {
      return computeFimsPositions(transactions.data, tokens.data ?? [])
    }
    return (summary.data?.positions ?? [])
      .filter((p) => p.units > 0)
      .map((p) => ({ currentValue: p.value, invested: null, pnl: null, symbol: p.symbol, units: p.units }))
      .sort((a, b) => (b.currentValue ?? 0) - (a.currentValue ?? 0))
  }, [transactions.data, tokens.data, summary.data])

  const tokenBySymbol = useMemo(() => new Map((tokens.data ?? []).map((token) => [token.symbol, token])), [tokens.data])

  const volatility = useMemo(() => {
    const totalValue = positions.reduce((sum, p) => sum + (p.currentValue ?? 0), 0)
    if (!totalValue) return null
    // Degraded mode serves no token volatility: a weighted 0 would masquerade
    // as "very low risk" — unknown must stay unknown.
    if (positions.every((p) => tokenBySymbol.get(p.symbol)?.volatility == null)) return null
    return positions.reduce(
      (sum, p) => sum + ((tokenBySymbol.get(p.symbol)?.volatility ?? 0) * (p.currentValue ?? 0)) / totalValue,
      0,
    )
  }, [positions, tokenBySymbol])

  if (memberQuery.isLoading || summary.isLoading) {
    return (
      <div className="flex flex-col gap-6">
        <Skeleton className="h-12 w-48" />
        <Skeleton className="h-16 w-64" />
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
    )
  }

  const data = summary.data
  if (!member || !data) {
    return <SimpleAccountEmpty account={account} />
  }

  const profitPositive = (data.profit ?? 0) >= 0
  const risk = volatility != null ? riskLevel(volatility) : null

  return (
    <div className="flex flex-col gap-7">
      <header className="flex items-center gap-3 pt-2">
        <SimpleUiAvatar name={member?.name ?? '?'} size="lg" />
        <div className="flex flex-col">
          <p className="font-semibold text-lg">{member?.name ?? t(($) => $.accountHello)}</p>
          <p className="text-muted-foreground text-sm">{t(($) => $.accountTotal)}</p>
        </div>
      </header>

      <section className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <p className="font-semibold text-5xl tabular-nums tracking-tight">{format(data.total)}</p>
          {data.yearlyRate != null ? (
            <span
              className={cn(
                'rounded-full px-2 py-0.5 font-medium text-sm tabular-nums',
                data.yearlyRate >= 0
                  ? 'bg-green-500/15 text-green-600 dark:text-green-400'
                  : 'bg-red-500/15 text-red-600 dark:text-red-400',
              )}
            >
              {signedPercent(data.yearlyRate)}
            </span>
          ) : null}
        </div>
        {data.invested != null ? (
          <p className="text-muted-foreground text-sm tabular-nums">
            {t(($) => $.accountInvested)} {format(data.invested)}
          </p>
        ) : null}
        {data.profit != null ? (
          <p
            className={cn(
              'font-medium text-lg tabular-nums',
              profitPositive ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400',
            )}
          >
            {t(($) => $.accountGains)} {profitPositive ? '+' : ''}
            {format(data.profit)}
            {data.profitRatio != null ? ` (${signedPercent(data.profitRatio)})` : ''}
          </p>
        ) : null}
        {volatility != null && risk ? (
          <p className="text-muted-foreground text-sm tabular-nums">
            {t(($) => $.accountVolatility)} : {(volatility * 100).toFixed(0)} % · {t(($) => $.accountRisk)} :{' '}
            {risk === 'veryLow'
              ? t(($) => $.riskVeryLow)
              : risk === 'low'
                ? t(($) => $.riskLow)
                : risk === 'medium'
                  ? t(($) => $.riskMedium)
                  : risk === 'high'
                    ? t(($) => $.riskHigh)
                    : t(($) => $.riskVeryHigh)}
          </p>
        ) : null}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="font-semibold text-base">{t(($) => $.accountAssets)}</h2>
        <div className="flex flex-col divide-y divide-border rounded-2xl border border-border bg-card">
          {positions.map((position) => (
            <AssetRow
              key={position.symbol}
              mint={tokenBySymbol.get(position.symbol)?.address ?? null}
              position={position}
              price={tokenBySymbol.get(position.symbol)?.value ?? null}
            />
          ))}
          {positions.length === 0 ? (
            <p className="px-4 py-6 text-center text-muted-foreground text-sm">{t(($) => $.accountNoAssets)}</p>
          ) : null}
        </div>
      </section>
    </div>
  )
}
