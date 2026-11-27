import { useIsAdmin } from '@workspace/db-react/use-is-admin'
import { isEnabled } from '@workspace/flags'
import { useTranslation } from '@workspace/i18n'
import { useLocation, useNavigate } from 'react-router'
import { isShellNavLinkActive } from './shell-nav.ts'
import type { ShellCommandGroup } from './use-shell-command-groups.tsx'

export function useShellCommandGroupNavigate(): ShellCommandGroup {
  const { t } = useTranslation('shell')
  const navigate = useNavigate()
  const { pathname } = useLocation()

  const isAdmin = useIsAdmin()

  const options: { label: string; path: string }[] = [
    { label: t(($) => $.labelDashboard), path: '/fims/community' },
    { label: t(($) => $.labelPortfolio), path: '/portfolio' },
    { label: t(($) => $.labelMyTransactions), path: '/fims/account' },
    { label: t(($) => $.labelSwap), path: '/fims/swap' },
    { label: t(($) => $.labelActivity), path: '/portfolio/activity' },
    { label: t(($) => $.labelFims), path: '/fims' },
    { label: t(($) => $.labelExplorer), path: '/explorer' },
    ...(isAdmin ? [{ label: t(($) => $.labelTools), path: '/tools' }] : []),
    { label: t(($) => $.labelSettings), path: '/settings' },
  ]

  if (isEnabled('developerMode')) {
    options.push({
      label: t(($) => $.labelDevelopment),
      path: '/dev',
    })
  }

  return {
    commands: options.map(({ label, path }) => ({
      disabled:
        path === '/fims' || path === '/portfolio' ? isShellNavLinkActive(pathname, path) : pathname.startsWith(path),
      handler: async () => {
        await navigate(path)
      },
      label: `${t(($) => $.commandNavigateTo)} ${label}`,
    })),
    label: t(($) => $.commandNavigate),
  }
}
