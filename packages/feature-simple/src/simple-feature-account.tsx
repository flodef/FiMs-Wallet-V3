import type { Account } from '@workspace/db/account/account'
import { useFimsMember, useFimsMemberSummary } from '@workspace/feature-fims/data-access/use-fims'
import { useFimsCurrency } from '@workspace/feature-fims/data-access/use-fims-currency'
import { useTranslation } from '@workspace/i18n'
import { Skeleton } from '@workspace/ui/components/skeleton'
import { cn } from '@workspace/ui/lib/utils'

function formatSignedPercent(ratio: number) {
  return `${ratio >= 0 ? '+' : ''}${(ratio * 100).toFixed(1)} %`
}

// Beginner "Mon Compte": one big number, the gain line underneath, then the
// asset list. Everything else (yields, cost basis, donation splits, ledger
// drill-down) is expert-mode material — deliberately absent here.
export function SimpleFeatureAccount({ account }: { account: Account }) {
  const { t } = useTranslation('simple')
  const { format } = useFimsCurrency()
  const { member } = useFimsMember(account.publicKey, account)
  const summary = useFimsMemberSummary(member?.id, account)

  if (summary.isLoading) {
    return (
      <div className="flex flex-col gap-6">
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-16 w-64" />
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
    )
  }

  const data = summary.data
  if (!data) {
    return <p className="pt-10 text-center text-muted-foreground">{t(($) => $.accountEmpty)}</p>
  }

  const profitPositive = data.profit >= 0
  const positions = [...data.positions].filter((p) => p.units !== 0).sort((a, b) => b.value - a.value)

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1 pt-2">
        <p className="text-muted-foreground text-sm">
          {t(($) => $.accountHello)}
          {member?.name ? ` ${member.name}` : ''}
        </p>
        <p className="font-medium text-muted-foreground text-sm">{t(($) => $.accountTotal)}</p>
        <p className="font-semibold text-5xl tabular-nums tracking-tight">{format(data.total)}</p>
        <p
          className={cn(
            'font-medium text-lg tabular-nums',
            profitPositive ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400',
          )}
        >
          {profitPositive ? '+' : ''}
          {format(data.profit)}
          {data.profitRatio != null ? ` (${formatSignedPercent(data.profitRatio)})` : ''}
        </p>
      </header>

      <section className="flex flex-col gap-3">
        <h2 className="font-semibold text-base">{t(($) => $.accountAssets)}</h2>
        <div className="flex flex-col divide-y divide-border rounded-2xl border border-border bg-card">
          {positions.map((position) => (
            <div className="flex items-center justify-between gap-3 px-4 py-3.5" key={position.symbol}>
              <div className="flex min-w-0 flex-col">
                <span className="truncate font-medium">{position.symbol}</span>
                <span className="text-muted-foreground text-sm tabular-nums">
                  {new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 }).format(position.units)}
                </span>
              </div>
              <span className="font-medium tabular-nums">{format(position.value)}</span>
            </div>
          ))}
          {positions.length === 0 ? (
            <p className="px-4 py-6 text-center text-muted-foreground text-sm">{t(($) => $.accountNoAssets)}</p>
          ) : null}
        </div>
      </section>
    </div>
  )
}
