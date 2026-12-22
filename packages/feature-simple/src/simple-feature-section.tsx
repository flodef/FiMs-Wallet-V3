import { useTranslation } from '@workspace/i18n'

// Temporary filler for sections landing in later milestones — keeps the
// bottom navigation fully navigable from day one. Sections are keyed (not
// parameterized with translated titles) so the i18n extractor sees every key.
export function SimpleFeatureSection({ section }: { section: 'fims' | 'transactions' }) {
  const { t } = useTranslation('simple')
  return (
    <div className="flex flex-col items-center gap-2 pt-20 text-center">
      <h1 className="font-semibold text-2xl">
        {section === 'fims' ? t(($) => $.navFims) : t(($) => $.navTransactions)}
      </h1>
      <p className="text-muted-foreground">{t(($) => $.comingSoon)}</p>
    </div>
  )
}
