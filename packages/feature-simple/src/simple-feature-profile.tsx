import { useSetting } from '@workspace/db-react/use-setting'
import { useFimsCurrency } from '@workspace/feature-fims/data-access/use-fims-currency'
import { useTranslation } from '@workspace/i18n'
import { Button } from '@workspace/ui/components/button'
import { UiIcon } from '@workspace/ui/components/ui-icon'
import { ellipsify } from '@workspace/ui/lib/ellipsify'
import { toastSuccess } from '@workspace/ui/lib/toast-success'
import { useSimpleAccount } from './simple-shell.tsx'
import { SimpleUiAvatar } from './simple-ui-avatar.tsx'
import { useSimplePortfolio } from './use-simple-portfolio.ts'
import { useUiModeSwitch } from './use-ui-mode.tsx'

// Profile: the v1 identity block lives here (avatar, member name, total
// value honoring the privacy setting), plus the wallet address, and the
// expert-mode escape hatch. The total is the exact same derivation as the
// account page through the shared useSimplePortfolio hook.
export function SimpleFeatureProfile() {
  const account = useSimpleAccount()
  const { t } = useTranslation('simple')
  const { format } = useFimsCurrency()
  const switchMode = useUiModeSwitch()
  const portfolio = useSimplePortfolio(account)
  const [privacySetting] = useSetting('fimsPrivacyHidden')
  const hidden = privacySetting === 'true'

  async function copyAddress() {
    await navigator.clipboard.writeText(account.publicKey)
    toastSuccess(t(($) => $.profileCopied))
  }

  return (
    <div className="flex flex-col gap-7 pt-2">
      <header className="flex items-center gap-3">
        <SimpleUiAvatar name={portfolio.member?.name ?? account.name ?? '?'} size="lg" />
        <div className="flex min-w-0 flex-col">
          <p className="truncate font-semibold text-lg">{portfolio.member?.name ?? account.name}</p>
          <button
            className="flex items-center gap-1 text-muted-foreground text-sm transition-colors hover:text-foreground"
            onClick={copyAddress}
            type="button"
          >
            <span className="tabular-nums">{ellipsify(account.publicKey)}</span>
            <UiIcon className="h-3.5 w-3.5" icon="copy" />
          </button>
        </div>
        {portfolio.member && portfolio.summary.data ? (
          <div className="ml-auto flex flex-col items-end">
            <span className="sr-only">{t(($) => $.accountTotal)}</span>
            <p className="font-semibold text-2xl tabular-nums">{hidden ? '•••' : format(portfolio.displayedTotal)}</p>
          </div>
        ) : null}
      </header>

      <section className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4">
        <div className="flex flex-col gap-1">
          <h2 className="font-semibold text-base">{t(($) => $.profileExpertTitle)}</h2>
          <p className="text-muted-foreground text-sm">{t(($) => $.profileExpertBody)}</p>
        </div>
        <Button onClick={() => void switchMode('expert')} variant="outline">
          {t(($) => $.profileExpertAction)}
        </Button>
      </section>
    </div>
  )
}
