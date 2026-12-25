import { useFimsTokens } from '@workspace/feature-fims/data-access/use-fims'
import { useFimsCurrency } from '@workspace/feature-fims/data-access/use-fims-currency'
import { useFimsEarnPool } from '@workspace/feature-fims/data-access/use-fims-earn'
import { useFimsWrappedConfig } from '@workspace/feature-fims/data-access/use-fims-wrapped'
import { FIMS_EARN_PRODUCTS } from '@workspace/feature-fims/fims-earn'
import { useTranslation } from '@workspace/i18n'
import { formatNumber } from '@workspace/i18n/format'
import { Skeleton } from '@workspace/ui/components/skeleton'
import { UiIcon } from '@workspace/ui/components/ui-icon'
import { useMemo, useState } from 'react'
import { SIMPLE_INVEST_CATEGORIES, SIMPLE_INVEST_SWAPS, simpleInvestMint } from './simple-invest-config.ts'
import { type SimpleInvestSelection, SimpleInvestSheet } from './simple-invest-sheet.tsx'
import { SimpleUiTokenIcon } from './simple-ui-token-icon.tsx'

// v1 risk bands — same thresholds as the account page gauge.
function riskKey(volatility: null | number): 'high' | 'low' | 'medium' | 'none' {
  if (volatility == null) return 'none'
  if (volatility >= 0.7) return 'high'
  if (volatility >= 0.4) return 'medium'
  return 'low'
}

const RISK_CLASSES: Record<string, string> = {
  high: 'bg-red-500/10 text-red-600 dark:text-red-400',
  low: 'bg-green-500/10 text-green-600 dark:text-green-400',
  medium: 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
  none: 'bg-muted text-muted-foreground',
}

// Beginner copy for products that have no row in the token list (the épargne
// share token and the custodial fund shares live outside the FiMs price
// sheet). Everything else takes the v1 French descriptions from the API.
function useStaticCopy() {
  const { t } = useTranslation('simple')
  return useMemo(
    () => ({
      EURF: { description: t(($) => $.investCopyFundEur), label: t(($) => $.investLabelFundEur) },
      jlEURC: { description: t(($) => $.investCopyEarnEuro), label: t(($) => $.investLabelEarnEuro) },
      USDF: { description: t(($) => $.investCopyFundUsd), label: t(($) => $.investLabelFundUsd) },
    }),
    [t],
  )
}

export function SimpleFeatureInvest() {
  const { t } = useTranslation('simple')
  const tokens = useFimsTokens()
  const wrapped = useFimsWrappedConfig()
  const copy = useStaticCopy()
  const [selection, setSelection] = useState<null | SimpleInvestSelection>(null)

  // Resolve every category's rows once: static swap catalog + live épargne
  // product + custodial shares when the config loads.
  const rows = useMemo(() => {
    const tokenBySymbol = new Map((tokens.data ?? []).map((token) => [token.symbol, token]))
    const list: { category: string; selection: SimpleInvestSelection }[] = []

    for (const product of FIMS_EARN_PRODUCTS) {
      const staticCopy = copy[product.symbol as keyof typeof copy]
      list.push({
        category: 'secure',
        selection: {
          description: staticCopy?.description ?? null,
          kind: 'earn',
          label: staticCopy?.label ?? product.symbol,
          mint: product.mint,
          priceEur: null,
          product,
          symbol: product.symbol,
          volatility: 0,
          yearlyYield: null,
        },
      })
    }

    for (const product of wrapped.data?.products ?? []) {
      if (!wrapped.data?.custody) continue
      const token = tokenBySymbol.get(product.symbol)
      const staticCopy = copy[product.symbol as keyof typeof copy]
      list.push({
        category: 'fund',
        selection: {
          description: token?.description ?? staticCopy?.description ?? null,
          kind: 'wrapped',
          label: token?.label ?? staticCopy?.label ?? product.symbol,
          mint: product.mint,
          priceEur: token?.value ?? null,
          symbol: product.symbol,
          volatility: token?.volatility ?? null,
          wrapped: {
            backingMint: product.backingMint,
            backingPerShare: product.backingPerShare,
            custody: wrapped.data.custody,
            decimals: 6,
            id: product.id,
          },
          yearlyYield: token?.yearlyYield ?? null,
        },
      })
    }

    for (const target of SIMPLE_INVEST_SWAPS) {
      const token = tokenBySymbol.get(target.symbol)
      const mint = simpleInvestMint(target.symbol, token?.address)
      if (!mint) continue
      list.push({
        category: target.category,
        selection: {
          description: token?.description ?? null,
          kind: 'swap',
          label: token?.label ?? target.symbol,
          mint,
          priceEur: token?.value ?? null,
          symbol: target.symbol,
          volatility: token?.volatility ?? null,
          yearlyYield: token?.yearlyYield ?? null,
        },
      })
    }
    return list
  }, [copy, tokens.data, wrapped.data])

  return (
    <div className="space-y-4 p-4">
      <p className="text-muted-foreground text-sm">{t(($) => $.investIntro)}</p>

      {SIMPLE_INVEST_CATEGORIES.map((category) => {
        const categoryRows = rows.filter((row) => row.category === category.id)
        return (
          <section className="overflow-hidden rounded-2xl border bg-card" key={category.id}>
            <header className="flex items-center gap-3 border-b p-4">
              <span
                className="flex size-9 items-center justify-center rounded-full"
                style={{
                  backgroundColor: `color-mix(in srgb, ${category.color} 15%, transparent)`,
                  color: category.color,
                }}
              >
                <UiIcon className="size-5" icon={category.icon} />
              </span>
              <div className="min-w-0 flex-1">
                <CategoryCopy id={category.id} />
              </div>
            </header>

            {category.id === 'fund' && categoryRows.length === 0 ? (
              <div className="p-4 text-muted-foreground text-sm">
                {wrapped.isLoading ? <Skeleton className="h-4 w-2/3" /> : t(($) => $.investFundUnavailable)}
              </div>
            ) : null}

            {categoryRows.length === 0 && category.id !== 'fund' ? (
              <div className="p-4 text-muted-foreground text-sm">
                {tokens.isLoading ? <Skeleton className="h-4 w-2/3" /> : t(($) => $.investEmpty)}
              </div>
            ) : null}

            <ul className="divide-y">
              {categoryRows.map((row) => (
                <InvestRow
                  key={`${row.selection.kind}-${row.selection.symbol}`}
                  onSelect={() => setSelection(row.selection)}
                  selection={row.selection}
                />
              ))}
            </ul>
          </section>
        )
      })}

      <SimpleInvestSheet onClose={() => setSelection(null)} selection={selection} />
    </div>
  )
}

// Type-safe copy lookups — flat literal keys, one branch per id. The
// codebase avoids dynamic i18n keys entirely (see FimsTxTypeLabel).
function CategoryCopy({ id }: { id: (typeof SIMPLE_INVEST_CATEGORIES)[number]['id'] }) {
  const { t } = useTranslation('simple')
  switch (id) {
    case 'secure':
      return (
        <>
          <h2 className="font-semibold">{t(($) => $.investCatSecureTitle)}</h2>
          <p className="truncate text-muted-foreground text-xs">{t(($) => $.investCatSecureDesc)}</p>
        </>
      )
    case 'fund':
      return (
        <>
          <h2 className="font-semibold">{t(($) => $.investCatFundTitle)}</h2>
          <p className="truncate text-muted-foreground text-xs">{t(($) => $.investCatFundDesc)}</p>
        </>
      )
    case 'top':
      return (
        <>
          <h2 className="font-semibold">{t(($) => $.investCatTopTitle)}</h2>
          <p className="truncate text-muted-foreground text-xs">{t(($) => $.investCatTopDesc)}</p>
        </>
      )
    case 'performance':
      return (
        <>
          <h2 className="font-semibold">{t(($) => $.investCatPerformanceTitle)}</h2>
          <p className="truncate text-muted-foreground text-xs">{t(($) => $.investCatPerformanceDesc)}</p>
        </>
      )
  }
}

function RiskLabel({ risk }: { risk: 'high' | 'low' | 'medium' | 'none' }) {
  const { t } = useTranslation('simple')
  switch (risk) {
    case 'high':
      return <>{t(($) => $.investRiskHigh)}</>
    case 'medium':
      return <>{t(($) => $.investRiskMedium)}</>
    case 'low':
      return <>{t(($) => $.investRiskLow)}</>
    case 'none':
      return <>{t(($) => $.investRiskNone)}</>
  }
}

function InvestRow({ onSelect, selection }: { onSelect: () => void; selection: SimpleInvestSelection }) {
  const { t } = useTranslation('simple')
  const { formatPrecise } = useFimsCurrency()
  const pool = useFimsEarnPool(selection.product ?? null)
  const risk = riskKey(selection.volatility)
  const apyBps = selection.kind === 'earn' ? (pool.data?.rateBps ?? null) : null

  return (
    <li>
      <button
        className="flex w-full items-center gap-3 p-4 text-left transition-colors hover:bg-muted/50"
        onClick={onSelect}
        type="button"
      >
        <SimpleUiTokenIcon className="size-10 shrink-0" mint={selection.mint} symbol={selection.symbol} />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{selection.label}</span>
          <span className="mt-0.5 flex items-center gap-1.5 text-xs">
            <span className={`rounded-full px-1.5 py-0.5 font-medium ${RISK_CLASSES[risk]}`}>
              <RiskLabel risk={risk} />
            </span>
            {apyBps != null ? (
              <span className="rounded-full bg-green-500/10 px-1.5 py-0.5 font-semibold text-green-600 dark:text-green-400">
                {formatNumber(apyBps / 100, { maximumFractionDigits: 1 })}% {t(($) => $.investApy)}
              </span>
            ) : selection.yearlyYield != null && selection.yearlyYield > 0 ? (
              <span className="text-muted-foreground">
                {formatNumber(selection.yearlyYield, { maximumFractionDigits: 1, style: 'percent' })}{' '}
                {t(($) => $.investPerYear)}
              </span>
            ) : null}
          </span>
        </span>
        <span className="shrink-0 text-right">
          {selection.priceEur != null ? (
            <span className="block font-medium text-sm">{formatPrecise(selection.priceEur)}</span>
          ) : null}
          <UiIcon className="mt-1 ml-auto size-4 text-muted-foreground" icon="chevronRight" />
        </span>
      </button>
    </li>
  )
}
