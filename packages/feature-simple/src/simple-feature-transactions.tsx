import { useSetting } from '@workspace/db-react/use-setting'
import { ExplorerUiTxExternalLink } from '@workspace/feature-explorer/ui/explorer-ui-tx-external-link'
import { useFimsCurrency } from '@workspace/feature-fims/data-access/use-fims-currency'
import type { FimsTransaction, FimsTransactionType } from '@workspace/feature-fims/fims-api'
import { formatDate, formatPreciseCurrency, formatShortCurrency } from '@workspace/feature-fims/fims-format'
import { getFimsTransactionType } from '@workspace/feature-fims/fims-transaction-type'
import { type FimsTxGroup, groupFimsTransactions } from '@workspace/feature-fims/fims-tx-groups'
import { FimsTxTypeLabel } from '@workspace/feature-fims/fims-tx-type-label'
import { useTranslation } from '@workspace/i18n'
import { formatNumber } from '@workspace/i18n/format'
import { Badge } from '@workspace/ui/components/badge'
import { Button } from '@workspace/ui/components/button'
import { Skeleton } from '@workspace/ui/components/skeleton'
import { UiDrawer } from '@workspace/ui/components/ui-drawer'
import { UiIcon } from '@workspace/ui/components/ui-icon'
import type { UiIconName } from '@workspace/ui/components/ui-icon-map'
import { cn } from '@workspace/ui/lib/utils'
import { useMemo, useState } from 'react'
import { useSimpleAccount } from './simple-shell.tsx'
import { useSimplePortfolio } from './use-simple-portfolio.ts'

// v1 type palette: deposit green, withdrawal red, donation pink, payment
// blue — extended for the v3-only kinds (conversions, CEX moves, tontine).
const TYPE_STYLE: Record<FimsTransactionType, { className: string; icon: UiIconName }> = {
  cex_in: { className: 'text-teal-500', icon: 'landmark' },
  cex_out: { className: 'text-amber-500', icon: 'landmark' },
  conversion: { className: 'text-violet-500', icon: 'swap' },
  deposit: { className: 'text-green-500', icon: 'arrowDown' },
  donation: { className: 'text-pink-500', icon: 'heart' },
  payment: { className: 'text-blue-500', icon: 'creditCard' },
  tontine: { className: 'text-orange-500', icon: 'handCoins' },
  withdrawal: { className: 'text-red-500', icon: 'arrowUp' },
}

interface TxRow {
  cost: number
  date: string
  group: FimsTxGroup
  id: number
  movement: number
  profit: number
  signature: null | string
  tokens: string[]
  type: FimsTransactionType
}

// Same derivation as the expert explorer: a conversion pair is one row,
// profit = current price x units - movement - cost per leg, zero on
// donation/payment rows.
function useTxRows(groups: FimsTxGroup[], priceBySymbol: Map<string, number>): TxRow[] {
  return useMemo(
    () =>
      groups.map((group) => {
        const [first] = group.legs
        const type = getFimsTransactionType(first)
        const movement = group.legs.reduce((sum, leg) => sum + leg.movement, 0)
        const cost = group.legs.reduce((sum, leg) => sum + leg.cost, 0)
        const profit = group.legs.reduce((sum, leg) => {
          if (type === 'donation' || type === 'payment' || leg.amount == null || leg.token == null) return sum
          const price = priceBySymbol.get(leg.token)
          if (price == null) return sum
          return sum + price * Number(leg.amount) - leg.movement - leg.cost
        }, 0)
        return {
          cost,
          date: first.date,
          group,
          id: first.id,
          movement,
          profit,
          signature: group.legs.find((leg) => leg.signature)?.signature ?? null,
          tokens: [...new Set(group.legs.map((leg) => leg.token).filter((token): token is string => token != null))],
          type,
        }
      }),
    [groups, priceBySymbol],
  )
}

function formatUnits(amount: null | string | undefined) {
  if (amount == null) return null
  const value = Number(amount)
  if (!Number.isFinite(value)) return null
  return formatNumber(value, { maximumFractionDigits: 4 })
}

function legLabel(leg: FimsTransaction) {
  const units = formatUnits(leg.amount)
  return units != null && leg.token ? `${units} ${leg.token}` : (leg.token ?? '')
}

export function SimpleFeatureTransactions() {
  const account = useSimpleAccount()
  const { t } = useTranslation('simple')
  const { format, currency, rates } = useFimsCurrency()
  const portfolio = useSimplePortfolio(account)
  const [privacySetting] = useSetting('fimsPrivacyHidden')
  const hidden = privacySetting === 'true'

  const priceBySymbol = useMemo(
    () =>
      new Map(
        (portfolio.tokens.data ?? [])
          .filter((token) => token.value != null)
          .map((token) => [token.symbol, token.value as number]),
      ),
    [portfolio.tokens.data],
  )
  const groups = useMemo(() => groupFimsTransactions(portfolio.transactions.data ?? []), [portfolio.transactions.data])
  const rows = useTxRows(groups, priceBySymbol)

  const [years, setYears] = useState<Set<number>>(new Set())
  const [mags, setMags] = useState<Set<number>>(new Set())
  const [types, setTypes] = useState<Set<string>>(new Set())
  const [tokenFilter, setTokenFilter] = useState<Set<string>>(new Set())
  const [costOnly, setCostOnly] = useState(false)
  const [selected, setSelected] = useState<null | TxRow>(null)

  const yearOf = (row: TxRow) => new Date(row.date).getFullYear()
  const magOf = (row: TxRow) => Math.floor(Math.log10(Math.max(1, Math.abs(row.movement))))

  // v1 cross-filters: each dimension's options come from the rows selected
  // by the OTHER dimensions — an active filter never hides its own options.
  const filteredBy = (exclude: 'mag' | 'token' | 'type' | 'year' | null) =>
    rows.filter(
      (row) =>
        (exclude === 'year' || years.size === 0 || years.has(yearOf(row))) &&
        (exclude === 'mag' || mags.size === 0 || mags.has(magOf(row))) &&
        (exclude === 'type' || types.size === 0 || types.has(row.type)) &&
        (exclude === 'token' || tokenFilter.size === 0 || row.tokens.some((token) => tokenFilter.has(token))) &&
        (!costOnly || row.cost < 0),
    )
  const visible = filteredBy(null).sort((a, b) => (a.date < b.date ? 1 : -1))

  const hasFilters = years.size > 0 || mags.size > 0 || types.size > 0 || tokenFilter.size > 0 || costOnly
  const resetFilters = () => {
    setYears(new Set())
    setMags(new Set())
    setTypes(new Set())
    setTokenFilter(new Set())
    setCostOnly(false)
  }
  const toggle = <V,>(set: Set<V>, value: V, apply: (s: Set<V>) => void) => {
    const next = new Set(set)
    if (next.has(value)) next.delete(value)
    else next.add(value)
    apply(next)
  }

  const typeOptions = [...new Set(filteredBy('type').map((row) => row.type))].sort()
  const yearOptions = [...new Set(filteredBy('year').map(yearOf))].sort((a, b) => b - a)
  const magOptions = [...new Set(filteredBy('mag').map(magOf))].sort((a, b) => a - b)
  const tokenOptions = [...new Set(filteredBy('token').flatMap((row) => row.tokens))].sort()

  const sum = (list: TxRow[], pick: (row: TxRow) => number) => list.reduce((total, row) => total + pick(row), 0)
  const profitTotal = types.has('donation') ? null : sum(visible, (row) => row.profit)
  const feesRows = visible.filter((row) => row.cost < 0)
  // v1 grand total: movements + profits + fees over the filtered rows.
  const grandTotal = sum(visible, (row) => row.movement + row.profit + row.cost)

  const money = (value: number) => (hidden ? '•••' : format(value))
  const precise = (value: number) => (hidden ? '•••' : formatPreciseCurrency(value, currency, rates))

  if (portfolio.isLoading || (portfolio.member && portfolio.transactions.isLoading)) {
    return (
      <div className="flex flex-col gap-4 pt-2">
        <Skeleton className="h-40 w-full rounded-2xl" />
        <Skeleton className="h-10 w-full rounded-xl" />
        <Skeleton className="h-64 w-full rounded-2xl" />
      </div>
    )
  }

  if (!portfolio.member) {
    return (
      <div className="flex flex-col items-center gap-2 pt-20 text-center">
        <h1 className="font-semibold text-2xl">{t(($) => $.navTransactions)}</h1>
        <p className="text-muted-foreground">{t(($) => $.accountEmpty)}</p>
      </div>
    )
  }

  if (portfolio.transactions.isError) {
    return (
      <div className="flex flex-col items-center gap-2 pt-20 text-center">
        <h1 className="font-semibold text-2xl">{t(($) => $.navTransactions)}</h1>
        <p className="text-muted-foreground">{t(($) => $.txError)}</p>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-5 pt-2">
      <h1 className="sr-only">{t(($) => $.navTransactions)}</h1>

      {rows.length ? (
        <section className="flex flex-col rounded-2xl border border-border bg-card">
          <h2 className="px-4 pt-3 font-semibold text-base">{t(($) => $.txSummaryTitle)}</h2>
          <div className="flex flex-col p-2">
            {typeOptions.map((type) => {
              const typeRows = filteredBy('type').filter((row) => row.type === type)
              if (!typeRows.length) return null
              const style = TYPE_STYLE[type as FimsTransactionType] ?? TYPE_STYLE.deposit
              const active = types.has(type)
              return (
                <button
                  className={cn(
                    'flex items-center gap-2 rounded-xl px-2 py-2 text-left transition-colors hover:bg-muted/60',
                    active ? 'bg-muted' : '',
                  )}
                  key={type}
                  onClick={() => toggle(types, type, setTypes)}
                  type="button"
                >
                  <UiIcon className={cn('h-5 w-5', style.className)} icon={style.icon} />
                  <span className="flex-1 text-sm">
                    <FimsTxTypeLabel transaction={{ type } as FimsTransaction} />
                  </span>
                  <span className="text-muted-foreground text-sm tabular-nums">{typeRows.length}</span>
                  <span className="w-24 text-right font-medium text-sm tabular-nums">
                    {money(sum(typeRows, (row) => row.movement))}
                  </span>
                </button>
              )
            })}
            {profitTotal !== null ? (
              <div className="flex items-center gap-2 px-2 py-2">
                <span className="flex-1 pl-7 text-sm">{t(($) => $.txSummaryProfit)}</span>
                <span className="text-muted-foreground text-sm tabular-nums">{visible.length}</span>
                <span
                  className={cn(
                    'w-24 text-right font-semibold text-sm tabular-nums',
                    profitTotal >= 0 ? 'text-green-500' : 'text-red-500',
                  )}
                >
                  {money(profitTotal)}
                </span>
              </div>
            ) : null}
            {feesRows.length ? (
              <button
                className={cn(
                  'flex items-center gap-2 rounded-xl px-2 py-2 text-left transition-colors hover:bg-muted/60',
                  costOnly ? 'bg-muted' : '',
                )}
                onClick={() => {
                  setCostOnly(!costOnly)
                  setTypes(new Set())
                }}
                type="button"
              >
                <span className="flex-1 pl-7 text-sm">{t(($) => $.txSummaryFees)}</span>
                <span className="text-muted-foreground text-sm tabular-nums">{feesRows.length}</span>
                <span className="w-24 text-right font-medium text-sm tabular-nums">
                  {money(sum(feesRows, (row) => row.cost))}
                </span>
              </button>
            ) : null}
            <button
              className="flex items-center gap-2 rounded-xl px-2 py-2 text-left transition-colors hover:bg-muted/60"
              onClick={resetFilters}
              type="button"
            >
              <span className="flex-1 pl-7 font-semibold text-sm">{t(($) => $.txSummaryTotal)}</span>
              <span className="text-muted-foreground text-sm tabular-nums">{visible.length}</span>
              <span className="w-24 text-right font-semibold text-sm tabular-nums">{money(grandTotal)}</span>
            </button>
          </div>
        </section>
      ) : null}

      {rows.length ? (
        <div className="flex flex-col gap-2">
          {yearOptions.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-muted-foreground text-xs">{t(($) => $.txFilterYear)}</span>
              {yearOptions.map((year) => (
                <Badge
                  className="cursor-pointer"
                  key={year}
                  onClick={() => toggle(years, year, setYears)}
                  variant={years.has(year) ? 'default' : 'outline'}
                >
                  {year}
                </Badge>
              ))}
            </div>
          ) : null}
          {magOptions.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-muted-foreground text-xs">{t(($) => $.txFilterMagnitude)}</span>
              {magOptions.map((mag) => (
                <Badge
                  className="cursor-pointer"
                  key={mag}
                  onClick={() => toggle(mags, mag, setMags)}
                  variant={mags.has(mag) ? 'default' : 'outline'}
                >
                  {formatShortCurrency(10 ** mag, currency, rates, 0)}–
                  {formatShortCurrency(10 ** (mag + 1), currency, rates, 0)}
                </Badge>
              ))}
            </div>
          ) : null}
          {tokenOptions.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-muted-foreground text-xs">{t(($) => $.txFilterToken)}</span>
              {tokenOptions.map((token) => (
                <Badge
                  className="cursor-pointer"
                  key={token}
                  onClick={() => toggle(tokenFilter, token, setTokenFilter)}
                  variant={tokenFilter.has(token) ? 'default' : 'outline'}
                >
                  {token}
                </Badge>
              ))}
            </div>
          ) : null}
          {hasFilters ? (
            <Button onClick={resetFilters} size="sm" variant="ghost">
              {t(($) => $.txFilterReset)}
            </Button>
          ) : null}
        </div>
      ) : null}

      <section className="flex flex-col rounded-2xl border border-border bg-card">
        {visible.length ? (
          visible.map((row) => {
            const style = TYPE_STYLE[row.type] ?? TYPE_STYLE.deposit
            return (
              <button
                className="flex items-center gap-3 border-border border-b px-4 py-3 text-left transition-colors last:border-b-0 hover:bg-muted/60"
                key={row.id}
                onClick={() => setSelected(row)}
                type="button"
              >
                <UiIcon className={cn('h-5 w-5 shrink-0', style.className)} icon={style.icon} />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate font-medium text-sm">
                    <FimsTxTypeLabel transaction={{ type: row.type } as FimsTransaction} />
                  </span>
                  <span className="text-muted-foreground text-xs">{formatDate(row.date)}</span>
                </span>
                <span className="flex flex-col items-end">
                  <span
                    className={cn(
                      'font-semibold text-sm tabular-nums',
                      row.movement >= 0 ? 'text-green-500' : 'text-red-500',
                    )}
                  >
                    {money(row.movement)}
                  </span>
                  <span className="text-muted-foreground text-xs tabular-nums">
                    {row.type === 'conversion' && row.tokens.length === 2
                      ? `${row.tokens[0]} → ${row.tokens[1]}`
                      : hidden
                        ? '•••'
                        : row.group.legs.map(legLabel).filter(Boolean).join(' → ')}
                  </span>
                </span>
              </button>
            )
          })
        ) : (
          <p className="px-4 py-8 text-center text-muted-foreground text-sm">
            {rows.length ? t(($) => $.txEmptyFiltered) : t(($) => $.txEmpty)}
          </p>
        )}
      </section>

      <TxDetailsDrawer
        format={format}
        hidden={hidden}
        onClose={() => setSelected(null)}
        precise={precise}
        row={selected}
      />
    </div>
  )
}

function TxDetailsDrawer({
  format,
  hidden,
  onClose,
  precise,
  row,
}: {
  format: (value: number) => string
  hidden: boolean
  onClose: () => void
  precise: (value: number) => string
  row: null | TxRow
}) {
  const { t } = useTranslation('simple')
  // Retain the last non-null row while the drawer slides out.
  const [lastRow, setLastRow] = useState(row)
  if (row && row !== lastRow) setLastRow(row)
  const shown = row ?? lastRow

  return (
    <UiDrawer label={t(($) => $.txDetailsLabel)} onClose={onClose} open={row !== null}>
      {shown ? (
        <div className="flex flex-col gap-4 p-4">
          <header className="flex items-center gap-3">
            <UiIcon
              className={cn('h-7 w-7', (TYPE_STYLE[shown.type] ?? TYPE_STYLE.deposit).className)}
              icon={(TYPE_STYLE[shown.type] ?? TYPE_STYLE.deposit).icon}
            />
            <div className="flex flex-col">
              <p className="font-semibold text-lg">
                <FimsTxTypeLabel transaction={{ type: shown.type } as FimsTransaction} />
              </p>
              <p className="text-muted-foreground text-sm">{formatDate(shown.date)}</p>
            </div>
            <p
              className={cn(
                'ml-auto font-semibold text-xl tabular-nums',
                shown.movement >= 0 ? 'text-green-500' : 'text-red-500',
              )}
            >
              {format(shown.movement)}
            </p>
            <Button aria-label={t(($) => $.assetClose)} onClick={onClose} size="icon" variant="ghost">
              <UiIcon icon="x" />
            </Button>
          </header>

          <dl className="flex flex-col gap-2.5">
            {shown.group.legs.map((leg) => {
              const units = formatUnits(leg.amount)
              if (units == null || !leg.token) return null
              return (
                <div className="flex items-baseline justify-between gap-3" key={leg.id}>
                  <dt className="text-muted-foreground text-sm">{leg.token}</dt>
                  <dd className="font-medium text-sm tabular-nums">{hidden ? '•••' : units}</dd>
                </div>
              )
            })}
            {shown.group.legs.map((leg) => {
              if (leg.amount == null || !leg.token || leg.movement === 0) return null
              const rate = Math.abs(leg.movement / Number(leg.amount))
              return (
                <div className="flex items-baseline justify-between gap-3" key={`rate-${leg.id}`}>
                  <dt className="text-muted-foreground text-sm">{t(($) => $.txDetailsRate, { token: leg.token })}</dt>
                  <dd className="text-sm tabular-nums">{precise(rate)}</dd>
                </div>
              )
            })}
            {shown.cost !== 0 ? (
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground text-sm">{t(($) => $.txSummaryFees)}</dt>
                <dd className="text-sm tabular-nums">{format(shown.cost)}</dd>
              </div>
            ) : null}
            {shown.profit !== 0 ? (
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground text-sm">{t(($) => $.txSummaryProfit)}</dt>
                <dd
                  className={cn(
                    'font-medium text-sm tabular-nums',
                    shown.profit >= 0 ? 'text-green-500' : 'text-red-500',
                  )}
                >
                  {format(shown.profit)}
                </dd>
              </div>
            ) : null}
            {shown.group.legs.some((leg) => leg.donationAmount != null) ? (
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground text-sm">{t(($) => $.txDetailsDonation)}</dt>
                <dd className="text-sm tabular-nums">
                  {shown.group.legs
                    .filter((leg) => leg.donationAmount != null)
                    .map((leg) => `${formatUnits(leg.donationAmount)} ${leg.token ?? ''}`)
                    .join(' + ')}
                </dd>
              </div>
            ) : null}
          </dl>

          {shown.signature ? (
            <ExplorerUiTxExternalLink
              className="flex items-center justify-center gap-1.5 rounded-xl border border-border px-3 py-2.5 text-sm transition-colors hover:bg-muted/60"
              signature={shown.signature}
            >
              {t(($) => $.txDetailsExplorer)}
              <UiIcon className="h-4 w-4" icon="externalLink" />
            </ExplorerUiTxExternalLink>
          ) : null}
        </div>
      ) : null}
    </UiDrawer>
  )
}
