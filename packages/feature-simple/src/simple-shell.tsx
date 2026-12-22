import type { Account } from '@workspace/db/account/account'
import { useAccountActive } from '@workspace/db-react/use-account-active'
import { UiLoaderFull } from '@workspace/ui/components/ui-loader-full'
import { Outlet, useOutletContext } from 'react-router'
import { SimpleUiLayout } from './simple-ui-layout.tsx'

// Beginner shell mount point: resolves the active account once, then every
// simple page reads it through outlet context. Without an account the root
// loader has already redirected to onboarding — this loader state is just the
// store catching up.
export function SimpleShell() {
  const account = useAccountActive()
  if (!account?.publicKey) {
    return <UiLoaderFull />
  }
  return (
    <SimpleUiLayout>
      <Outlet context={{ account } satisfies SimpleOutletContext} />
    </SimpleUiLayout>
  )
}

export interface SimpleOutletContext {
  account: Account
}

export function useSimpleAccount(): Account {
  return useOutletContext<SimpleOutletContext>().account
}
