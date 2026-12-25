import type { AppContext } from '@workspace/context/app-context'
import { optionsAccount } from '@workspace/db-react/options-account'
import { optionsNetwork } from '@workspace/db-react/options-network'
import { optionsSetting } from '@workspace/db-react/options-setting'
import { optionsWallet } from '@workspace/db-react/options-wallet'
import { queryClient } from '@workspace/db-react/query-client'
import { useSetting } from '@workspace/db-react/use-setting'
import { getEntrypoint } from '@workspace/env/get-entrypoint'
import { FimsChainEvents } from '@workspace/feature-fims/data-access/use-chain-events'
import {
  FimsPortfolioLedgerProvider,
  FimsPortfolioMemberHeaderProvider,
  FimsPortfolioPricingProvider,
} from '@workspace/feature-fims/fims-portfolio-pricing-provider'
import { FimsSessionFailureToaster } from '@workspace/feature-fims/fims-session-failure-toaster'
import { FimsUiVersionNotes } from '@workspace/feature-fims/fims-ui-version-notes'
import { DemoTour } from '@workspace/feature-onboarding/demo/demo-tour'
import { UiErrorBoundary } from '@workspace/ui/components/ui-error-boundary'
import { UiLoaderFull } from '@workspace/ui/components/ui-loader-full'
import { UiNotFound } from '@workspace/ui/components/ui-not-found'
import { lazy } from 'react'
import { createHashRouter, Navigate, Outlet, type RouteObject } from 'react-router'
import { rootRouteLoader } from './data-access/root-route-loader.tsx'
import { AdminOnlyRoute } from './ui/admin-only-route.tsx'
import { ShellUiLayout } from './ui/shell-ui-layout.tsx'

const DevRoutes = lazy(() => import('@workspace/feature-dev/dev-routes'))
const ExplorerRoutes = lazy(() => import('@workspace/feature-explorer/explorer-routes'))
const FimsRoutes = lazy(() => import('@workspace/feature-fims/fims-routes'))
const OnboardingRoutes = lazy(() => import('@workspace/feature-onboarding/onboarding-routes'))
const PortfolioRoutes = lazy(() => import('@workspace/feature-portfolio/portfolio-routes'))
const FimsModals = lazy(() => import('@workspace/feature-fims/fims-modals'))
const ToolsRoutes = lazy(() => import('@workspace/feature-tools/tools-routes'))
const SettingsFeatureReset = lazy(() => import('@workspace/feature-settings/settings-feature-reset'))
const SettingsRoutes = lazy(() => import('@workspace/feature-settings/settings-routes'))
const SimpleShell = lazy(() =>
  import('@workspace/feature-simple/simple-shell').then((m) => ({ default: m.SimpleShell })),
)
const SimpleFeatureAccount = lazy(() =>
  import('@workspace/feature-simple/simple-feature-account').then((m) => ({ default: m.SimpleFeatureAccount })),
)
const SimpleFeatureInvest = lazy(() =>
  import('@workspace/feature-simple/simple-feature-invest').then((m) => ({ default: m.SimpleFeatureInvest })),
)
const SimpleFeatureProfile = lazy(() =>
  import('@workspace/feature-simple/simple-feature-profile').then((m) => ({ default: m.SimpleFeatureProfile })),
)
const SimpleFeatureTransactions = lazy(() =>
  import('@workspace/feature-simple/simple-feature-transactions').then((m) => ({
    default: m.SimpleFeatureTransactions,
  })),
)
const SimpleFeatureSection = lazy(() =>
  import('@workspace/feature-simple/simple-feature-section').then((m) => ({ default: m.SimpleFeatureSection })),
)
const RequestRoutes = lazy(() => import('@workspace/feature-request/request-routes'))

function IndexRedirect() {
  const [uiMode] = useSetting('uiMode')
  // Beginner mode is the default: only explicit expert users land on the
  // portfolio shell. The escape hatch lives in the simple profile tab and in
  // the expert settings.
  return <Navigate replace to={uiMode === 'expert' ? '/portfolio' : '/account'} />
}

function getRoutes() {
  switch (getEntrypoint()) {
    case 'onboarding':
      return getOnboardingRoutes()
    case 'request':
      return getRequestRoutes()
    default:
      return getAppRoutes()
  }
}

export function createRouter(ctx: AppContext) {
  return createHashRouter([
    {
      children: getRoutes(),
      element: (
        <FimsPortfolioLedgerProvider>
          <FimsPortfolioPricingProvider>
            <FimsPortfolioMemberHeaderProvider>
              <Outlet />
              <DemoTour />
              <FimsChainEvents />
              <FimsSessionFailureToaster />
              <FimsUiVersionNotes />
            </FimsPortfolioMemberHeaderProvider>
          </FimsPortfolioPricingProvider>
        </FimsPortfolioLedgerProvider>
      ),
      errorElement: <UiErrorBoundary />,
      hydrateFallbackElement: <UiLoaderFull />,
      id: 'root',
      loader: rootRouteLoader(ctx),
      shouldRevalidate: () =>
        [
          queryClient.getQueryState(optionsAccount.findMany(ctx, {}).queryKey)?.isInvalidated,
          queryClient.getQueryState(optionsNetwork.findMany(ctx, {}).queryKey)?.isInvalidated,
          queryClient.getQueryState(optionsSetting.findMany(ctx, {}).queryKey)?.isInvalidated,
          queryClient.getQueryState(optionsWallet.findMany(ctx, {}).queryKey)?.isInvalidated,
        ].some((isInvalidated) => isInvalidated || false),
    },
  ])
}

function getAppRoutes(): RouteObject[] {
  return [
    { element: <IndexRedirect />, index: true },
    {
      children: [
        // Dev tooling (raw IndexedDB writes, vault inspection) can corrupt the
        // local wallet store — never mount it in production builds.
        ...(import.meta.env.DEV ? [{ element: <DevRoutes />, path: 'dev/*' }] : []),
        { element: <ExplorerRoutes basePath="/explorer" />, path: 'explorer/*' },
        { element: <FimsRoutes />, path: 'fims/*' },
        { element: <PortfolioRoutes />, path: 'portfolio/*' },
        { element: <SettingsRoutes />, path: 'settings/*' },
        {
          element: (
            <AdminOnlyRoute>
              <ToolsRoutes />
            </AdminOnlyRoute>
          ),
          path: 'tools/*',
        },
        { element: <UiNotFound />, path: '*' },
      ],
      element: <ShellUiLayout />,
    },
    // Simple mode is its own shell at clean root-level paths: none of the
    // expert chrome (header, footer nav, network banners) wraps it. The FiMs
    // tab lives at /community — bare /fims stays the expert dashboard entry.
    {
      children: [
        { element: <SimpleFeatureAccount />, path: 'account' },
        { element: <SimpleFeatureInvest />, path: 'invest' },
        { element: <SimpleFeatureTransactions />, path: 'transactions' },
        { element: <SimpleFeatureSection section="fims" />, path: 'community' },
        { element: <SimpleFeatureProfile />, path: 'profile' },
      ],
      element: <SimpleShell />,
    },
    // Legacy beginner-shell URLs from the first rollout redirect to account.
    { element: <Navigate replace to="/account" />, path: 'simple/*' },
    { element: <FimsModals />, path: 'modals/*' },
    { element: <OnboardingRoutes redirectTo="/" />, path: 'onboarding/*' },
    { element: <SettingsFeatureReset />, path: 'reset' },
  ]
}

function getOnboardingRoutes(): RouteObject[] {
  return [
    { element: <Navigate replace to="/onboarding" />, index: true },
    { element: <OnboardingRoutes redirectTo="/onboarding/complete" />, path: 'onboarding/*' },
    { element: <UiNotFound />, path: '*' },
  ]
}

function getRequestRoutes(): RouteObject[] {
  return [
    { element: <Navigate replace to="/request" />, index: true },
    {
      element: <RequestRoutes />,
      id: 'request',
      loader: async () => {
        const { requestRouteLoader } = await import('@workspace/feature-request/data-access/request-route-loader')
        return await requestRouteLoader()
      },
      path: 'request/*',
    },
    { element: <UiNotFound />, path: '*' },
  ]
}
