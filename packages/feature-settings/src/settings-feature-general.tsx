import { useIsAdmin } from '@workspace/db-react/use-is-admin'
import { useTranslation } from '@workspace/i18n'
import { Button } from '@workspace/ui/components/button'
import { UiCard } from '@workspace/ui/components/ui-card'
import { Link } from 'react-router'
import { useSettingsPage } from './data-access/use-settings-page.tsx'
import { SettingsFeatureGeneralApiSettings } from './settings-feature-general-api-settings.tsx'
import { SettingsFeatureGeneralExplorer } from './settings-feature-general-explorer.tsx'
import { SettingsFeatureGeneralLanguage } from './settings-feature-general-language.tsx'
import { SettingsFeatureGeneralPrivacy } from './settings-feature-general-privacy.tsx'
import { SettingsFeatureGeneralSecurity } from './settings-feature-general-security.tsx'
import { SettingsFeatureGeneralSendCap } from './settings-feature-general-send-cap.tsx'
import { SettingsFeatureGeneralTheme } from './settings-feature-general-theme.tsx'
import { SettingsFeatureGeneralUiMode } from './settings-feature-general-ui-mode.tsx'
import { SettingsFeatureGeneralWallpaper } from './settings-feature-general-wallpaper.tsx'
import { SettingsFeatureGeneralWithdrawal } from './settings-feature-general-withdrawal.tsx'

export function SettingsFeatureGeneral() {
  const { t } = useTranslation('settings')
  const page = useSettingsPage({ pageId: 'general' })
  // The apiEndpoint override is admin-only: a malicious endpoint could serve a
  // poisoned address book and redirect outgoing transfers.
  const isAdmin = useIsAdmin()
  return (
    <div className="space-y-2 md:space-y-4">
      <UiCard
        backButtonProps={{ className: 'md:hidden' }}
        backButtonTo="/settings"
        contentProps={{ className: 'space-y-2 md:space-y-6 md:py-2' }}
        description={page.description}
        title={page.name}
      >
        <div className="grid gap-4 sm:grid-cols-4">
          <SettingsFeatureGeneralLanguage />
          <SettingsFeatureGeneralTheme />
          <SettingsFeatureGeneralExplorer />
          <SettingsFeatureGeneralUiMode />
        </div>
        <SettingsFeatureGeneralWallpaper />
        <SettingsFeatureGeneralSendCap />
        <SettingsFeatureGeneralWithdrawal />
        <SettingsFeatureGeneralPrivacy />
        <SettingsFeatureGeneralSecurity />
      </UiCard>
      {isAdmin ? (
        <UiCard
          contentProps={{ className: 'space-y-2 md:space-y-6 md:py-2' }}
          title={t(($) => $.pageGeneralApiSettings)}
        >
          <SettingsFeatureGeneralApiSettings />
        </UiCard>
      ) : null}
      <UiCard
        className="border-red-500"
        contentProps={{ className: 'grid gap-6' }}
        title={t(($) => $.pageGeneralDangerZone)}
      >
        <Button asChild variant="destructive">
          <Link to="/reset">{t(($) => $.pageGeneralReset)}</Link>
        </Button>
      </UiCard>
    </div>
  )
}
