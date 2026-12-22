import { useTranslation } from '@workspace/i18n'
import { UiIcon } from '@workspace/ui/components/ui-icon'
import type { UiIconName } from '@workspace/ui/components/ui-icon-map'
import { cn } from '@workspace/ui/lib/utils'
import type { ReactNode } from 'react'
import { NavLink } from 'react-router'
import { SimpleUiBetaBanner } from './simple-ui-beta-banner.tsx'

// Beginner shell: content centered in a narrow column, thumb-friendly bottom
// navigation. No sidebar, no command menu, no network pickers — the whole
// point is that there is nothing to configure. Routes live at clean root
// level (/account, /invest…) — the word "simple" belongs nowhere in a URL.
export function SimpleUiLayout({ children }: { children: ReactNode }) {
  const { t } = useTranslation('simple')
  // Labels are resolved inside the component (not in a module-level table) so
  // the i18n extractor statically sees every key.
  const items: { icon: UiIconName; label: string; to: string }[] = [
    { icon: 'wallet', label: t(($) => $.navAccount), to: '/account' },
    { icon: 'handCoins', label: t(($) => $.navInvest), to: '/invest' },
    { icon: 'transactions', label: t(($) => $.navTransactions), to: '/transactions' },
    { icon: 'dashboard', label: t(($) => $.navFims), to: '/community' },
    { icon: 'settings', label: t(($) => $.navProfile), to: '/profile' },
  ]
  return (
    <div className="flex min-h-dvh flex-col bg-background">
      {/* The beta warning stays visible in beginner mode too — it carries the
          no-deposit safety message. It lives INSIDE the min-h-dvh column so
          heights sum to exactly the viewport: no phantom scrollbar. */}
      <SimpleUiBetaBanner />
      <main className="mx-auto w-full max-w-lg flex-1 px-4 pt-6 pb-28">{children}</main>
      <nav className="fixed inset-x-0 bottom-0 z-40 border-border border-t bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80">
        <div className="mx-auto flex max-w-lg items-stretch justify-between px-1 pb-[env(safe-area-inset-bottom)]">
          {items.map((item) => (
            <NavLink
              className={({ isActive }) =>
                cn(
                  'flex flex-1 flex-col items-center gap-0.5 py-2 font-medium text-[10px] transition-colors',
                  isActive ? 'text-primary' : 'text-muted-foreground hover:text-foreground',
                )
              }
              end={item.to === '/account'}
              key={item.to}
              to={item.to}
            >
              <UiIcon className="h-5 w-5" icon={item.icon} />
              <span className="truncate">{item.label}</span>
            </NavLink>
          ))}
        </div>
      </nav>
    </div>
  )
}
