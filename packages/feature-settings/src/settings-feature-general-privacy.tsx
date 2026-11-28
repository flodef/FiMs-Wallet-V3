import { useNetworkActive } from '@workspace/db-react/use-network-active'
import { useSetting } from '@workspace/db-react/use-setting'
import { useTranslation } from '@workspace/i18n'
import { Label } from '@workspace/ui/components/label'
import { Switch } from '@workspace/ui/components/switch'
import { useId } from 'react'

export function SettingsFeatureGeneralPrivacy() {
  const { t } = useTranslation('settings')
  const id = useId()
  const [enabled, setEnabled] = useSetting('privacyDevnetEnabled')
  const network = useNetworkActive()
  const checked = enabled === 'true'
  if (network.type !== 'solana:devnet') return null
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-3">
        <Switch checked={checked} id={id} onCheckedChange={(value) => void setEnabled(value ? 'true' : 'false')} />
        <Label htmlFor={id}>{t(($) => $.pageGeneralPrivacyDevnet)}</Label>
      </div>
      <p className="max-w-2xl text-muted-foreground text-sm">{t(($) => $.pageGeneralPrivacyDevnetHint)}</p>
    </div>
  )
}
