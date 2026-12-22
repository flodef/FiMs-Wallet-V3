import { useTranslation } from '@workspace/i18n'

// Temporary filler for sections landing in later milestones — keeps the
// bottom navigation fully navigable from day one.
export function SimpleFeaturePlaceholder({ title }: { title: string }) {
  const { t } = useTranslation('simple')
  return (
    <div className="flex flex-col items-center gap-2 pt-20 text-center">
      <h1 className="font-semibold text-2xl">{title}</h1>
      <p className="text-muted-foreground">{t(($) => $.comingSoon)}</p>
    </div>
  )
}
