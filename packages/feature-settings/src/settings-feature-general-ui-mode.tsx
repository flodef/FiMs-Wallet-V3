import { useSetting } from '@workspace/db-react/use-setting'
import { useTranslation } from '@workspace/i18n'
import { Label } from '@workspace/ui/components/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@workspace/ui/components/select'
import { useId } from 'react'
import { useNavigate } from 'react-router'

// Beginner/expert shell switch on the expert side — the mirror of the escape
// hatch in the simple profile tab. Switching navigates immediately: the root
// redirect only applies to fresh visits.
export function SettingsFeatureGeneralUiMode() {
  const { t } = useTranslation('settings')
  const modeId = useId()
  const [uiMode, setUiMode] = useSetting('uiMode')
  const navigate = useNavigate()
  const selected = uiMode === 'expert' ? 'expert' : 'simple'

  async function handleChange(mode: string) {
    await setUiMode(mode)
    if (mode === 'simple') {
      await navigate('/account')
    }
  }

  return (
    <div className="space-y-2">
      <Label htmlFor={modeId}>{t(($) => $.pageGeneralUiMode)}</Label>
      <Select onValueChange={(mode) => void handleChange(mode)} value={selected}>
        <SelectTrigger id={modeId}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem disabled={selected === 'simple'} value="simple">
            {t(($) => $.pageGeneralUiModeSimple)}
          </SelectItem>
          <SelectItem disabled={selected === 'expert'} value="expert">
            {t(($) => $.pageGeneralUiModeExpert)}
          </SelectItem>
        </SelectContent>
      </Select>
    </div>
  )
}
