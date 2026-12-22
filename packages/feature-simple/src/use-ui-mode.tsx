import { useSetting } from '@workspace/db-react/use-setting'
import { useCallback } from 'react'
import { useNavigate } from 'react-router'

export type UiMode = 'expert' | 'simple'

// Beginner mode is the default for everyone — expert mode is opt-in and
// persisted in the wallet settings store.
export function useUiMode(): { isSimple: boolean; mode: UiMode; setMode: (mode: UiMode) => Promise<void> } {
  const [stored, setStored] = useSetting('uiMode')
  const mode: UiMode = stored === 'expert' ? 'expert' : 'simple'
  const setMode = useCallback((next: UiMode) => setStored(next), [setStored])
  return { isSimple: mode === 'simple', mode, setMode }
}

// One-tap jump between the two worlds: simple home <-> expert portfolio.
export function useUiModeSwitch() {
  const { setMode } = useUiMode()
  const navigate = useNavigate()
  return useCallback(
    async (mode: UiMode) => {
      await setMode(mode)
      navigate(mode === 'simple' ? '/account' : '/portfolio', { replace: true })
    },
    [setMode, navigate],
  )
}
