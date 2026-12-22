import type { Account } from '@workspace/db/account/account'
import { useTranslation } from '@workspace/i18n'
import { Button } from '@workspace/ui/components/button'
import { UiIcon } from '@workspace/ui/components/ui-icon'
import { ellipsify } from '@workspace/ui/lib/ellipsify'
import { toastSuccess } from '@workspace/ui/lib/toast-success'
import { SimpleUiAvatar } from './simple-ui-avatar.tsx'
import { useUiModeSwitch } from './use-ui-mode.tsx'

// Minimal profile for now: identity, wallet address, and the expert-mode
// escape hatch. The full settings page (wallet management, CEX links,
// avatar editing) lands with milestone M5 — but nobody must ever be trapped
// in beginner mode, so the switch ships from day one.
export function SimpleFeatureProfile({ account }: { account: Account }) {
  const { t } = useTranslation('simple')
  const switchMode = useUiModeSwitch()

  async function copyAddress() {
    await navigator.clipboard.writeText(account.publicKey)
    toastSuccess(t(($) => $.profileCopied))
  }

  return (
    <div className="flex flex-col gap-7 pt-2">
      <header className="flex items-center gap-3">
        <SimpleUiAvatar name={account.name ?? '?'} size="lg" />
        <div className="flex min-w-0 flex-col">
          <p className="truncate font-semibold text-lg">{account.name}</p>
          <button
            className="flex items-center gap-1 text-muted-foreground text-sm transition-colors hover:text-foreground"
            onClick={copyAddress}
            type="button"
          >
            <span className="tabular-nums">{ellipsify(account.publicKey)}</span>
            <UiIcon className="h-3.5 w-3.5" icon="copy" />
          </button>
        </div>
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
