import { useTranslation } from '@workspace/i18n'
import { Alert, AlertDescription, AlertTitle } from '@workspace/ui/components/alert'
import { UiIcon } from '@workspace/ui/components/ui-icon'

// Same experimental-software warning as the expert shell, duplicated here
// because feature-simple cannot import feature-shell (the router there
// already depends on this package — the other direction would be circular).
const BETA_HOSTNAME = 'wallet-v3.fims.fi'

export function SimpleUiBetaBanner() {
  const { t } = useTranslation('simple')
  if (typeof window === 'undefined' || window.location.hostname !== BETA_HOSTNAME) {
    return null
  }
  return (
    <Alert className="rounded-none border-x-0 border-t-0" variant="warning">
      <UiIcon icon="alert" />
      <AlertTitle>{t(($) => $.betaWarningTitle)}</AlertTitle>
      <AlertDescription>{t(($) => $.betaWarningBody)}</AlertDescription>
    </Alert>
  )
}
