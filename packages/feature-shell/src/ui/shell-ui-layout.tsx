import { useIsAdmin } from '@workspace/db-react/use-is-admin'
import { useNetworkActive } from '@workspace/db-react/use-network-active'
import { useSetting } from '@workspace/db-react/use-setting'
import { FimsExpertAutoSignIn } from '@workspace/feature-fims/fims-expert-auto-sign-in'
import { FimsFeatureGasTopup } from '@workspace/feature-fims/fims-feature-gas-topup'
import { FimsFeatureRentReclaim } from '@workspace/feature-fims/fims-feature-rent-reclaim'
import { FimsFeatureSolExcess } from '@workspace/feature-fims/fims-feature-sol-excess'
import { useDemoState } from '@workspace/feature-onboarding/demo/demo-store'
import { useTranslation } from '@workspace/i18n'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@workspace/ui/components/dropdown-menu'
import { UiIcon } from '@workspace/ui/components/ui-icon'
import type { UiIconName } from '@workspace/ui/components/ui-icon-map'
import { getColorByName } from '@workspace/ui/lib/get-initials-colors'
import { cn } from '@workspace/ui/lib/utils'
import { useMemo } from 'react'
import { Navigate, NavLink, Outlet, useLocation, useNavigate } from 'react-router'
import { isShellNavLinkActive } from './shell-nav.ts'
import { ShellUiBetaBanner } from './shell-ui-beta-banner.tsx'
import { ShellUiCommandMenu } from './shell-ui-command-menu.tsx'
import { ShellUiHelpDemo } from './shell-ui-help-demo.tsx'
import { ShellUiMenu } from './shell-ui-menu.tsx'
import { ShellUiMenuActions } from './shell-ui-menu-actions.tsx'
import { ShellUiNetworkBanner } from './shell-ui-network-banner.tsx'

export interface ShellLayoutLink {
  icon: UiIconName
  label: string
  to: string
}

export function ShellUiLayout() {
  const activeNetwork = useNetworkActive()
  const [uiMode] = useSetting('uiMode')
  const demo = useDemoState()
  const [wallpaper] = useSetting('themeWallpaper')
  const { border } = useMemo(() => getColorByName(activeNetwork.color ?? 'green'), [activeNetwork])
  const { t } = useTranslation('shell')
  const isAdmin = useIsAdmin()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const links: ShellLayoutLink[] = [
    { icon: 'dashboard', label: t(($) => $.labelDashboard), to: '/fims/community' },
    { icon: 'portfolio', label: t(($) => $.labelPortfolio), to: '/portfolio' },
    { icon: 'transactions', label: t(($) => $.labelMyTransactions), to: '/fims/account' },
    { icon: 'swap', label: t(($) => $.labelSwap), to: '/fims/swap' },
    { icon: 'activity', label: t(($) => $.labelActivity), to: '/portfolio/activity' },
    { icon: 'more', label: t(($) => $.labelMore), to: '/fims' },
    // Raw protocol tooling is admin-only — not a place for regular users.
    ...(isAdmin ? [{ icon: 'tools' as const, label: t(($) => $.labelTools), to: '/tools' }] : []),
    { icon: 'settings', label: t(($) => $.labelSettings), to: '/settings' },
  ]
  const mobileLinks = links.slice(0, 4)
  const overflowLinks = links.slice(4)
  const overflowActive = overflowLinks.some(({ to }) => isShellNavLinkActive(pathname, to))

  const navLink = ({ icon, label, to }: ShellLayoutLink) => (
    <NavLink
      className={() =>
        cn('flex min-w-0 flex-1 flex-col items-center gap-1 pt-2 pb-1 text-[10px] md:gap-2 md:text-md', {
          'bg-primary/15 font-semibold text-primary': isShellNavLinkActive(pathname, to),
        })
      }
      key={to}
      prefetch="viewport"
      to={to}
    >
      <UiIcon className="size-4 shrink-0 md:size-6" icon={icon} />
      <span className="max-w-full text-center leading-tight md:truncate">{label}</span>
    </NavLink>
  )

  // The expert shell is opt-in only: beginner-mode users who land here (old
  // bookmarks, shared links) bounce back to the simple account page. The demo
  // tour is the one exception — it IS a guided visit of the expert interface.
  if (uiMode !== 'expert' && !demo.active) {
    return <Navigate replace to="/account" />
  }

  return (
    <div className="relative flex h-full flex-col items-stretch justify-between">
      {wallpaper ? (
        <>
          <div
            aria-hidden
            className="absolute inset-0 -z-10 bg-center bg-cover"
            style={{ backgroundImage: `url(${wallpaper})` }}
          />
          {/* Readability scrim over the custom wallpaper. */}
          <div aria-hidden className="absolute inset-0 -z-10 bg-background/75" />
        </>
      ) : null}
      <ShellUiCommandMenu />
      <FimsExpertAutoSignIn />
      {/* Proactive FiMs prompts only make sense on mainnet: the quotes and
          conversions go through Jupiter, and an auto-open dialog on
          devnet/localnet breaks scripted flows (e2e) and nags testers. */}
      {activeNetwork.type === 'solana:mainnet' ? (
        <>
          <FimsFeatureRentReclaim />
          <FimsFeatureGasTopup />
          <FimsFeatureSolExcess />
        </>
      ) : null}
      <header
        className={cn('flex items-center justify-between bg-secondary/30', {
          [`border-b-2 ${border}`]: !!activeNetwork.color,
        })}
      >
        <ShellUiMenu />
        <div className="flex items-center gap-1 pr-2">
          <ShellUiHelpDemo />
          <ShellUiMenuActions />
        </div>
      </header>
      <ShellUiBetaBanner />
      <ShellUiNetworkBanner network={activeNetwork} />
      <main className="flex-1 overflow-y-auto p-1 md:p-2 lg:p-4">
        <Outlet />
      </main>
      <footer className="bg-secondary/30 pb-[env(safe-area-inset-bottom)]">
        <nav className="hidden items-center justify-between md:flex">{links.map(navLink)}</nav>
        <nav className="flex items-center justify-between md:hidden">
          {mobileLinks.map(navLink)}
          <DropdownMenu>
            <DropdownMenuTrigger
              className={cn('flex min-w-0 flex-1 flex-col items-center gap-1 pt-2 pb-1 text-[10px]', {
                'bg-primary/15 font-semibold text-primary': overflowActive,
              })}
            >
              <UiIcon className="size-4 shrink-0" icon="more" />
              <span className="max-w-full text-center leading-tight">{t(($) => $.labelMore)}</span>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" side="top">
              {overflowLinks.map(({ icon, label, to }) => (
                <DropdownMenuItem key={to} onSelect={() => void navigate(to)}>
                  <UiIcon className="size-4" icon={icon} />
                  {to === '/fims' ? t(($) => $.labelFims) : label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </nav>
      </footer>
    </div>
  )
}
