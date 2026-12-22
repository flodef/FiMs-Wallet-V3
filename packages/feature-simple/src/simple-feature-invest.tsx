import { useTranslation } from '@workspace/i18n'

// Placeholder for the guided invest flow (M2) — categories, assets, swap.
export function SimpleFeatureInvest() {
  const { t } = useTranslation('simple')
  return (
    <div className="flex flex-col items-center gap-2 pt-20 text-center">
      <h1 className="font-semibold text-2xl">{t(($) => $.navInvest)}</h1>
      <p className="text-muted-foreground">{t(($) => $.comingSoon)}</p>
    </div>
  )
}
