import { useAccountActive } from '@workspace/db-react/use-account-active'
import { useTranslation } from '@workspace/i18n'
import { UiLoaderFull } from '@workspace/ui/components/ui-loader-full'
import { Navigate, Route, Routes } from 'react-router'
import { SimpleFeatureAccount } from './simple-feature-account.tsx'
import { SimpleFeaturePlaceholder } from './simple-feature-placeholder.tsx'
import { SimpleFeatureProfile } from './simple-feature-profile.tsx'
import { SimpleUiLayout } from './simple-ui-layout.tsx'

export default function SimpleRoutes() {
  const account = useAccountActive()
  const { t } = useTranslation('simple')
  if (!account?.publicKey) {
    return <UiLoaderFull />
  }
  return (
    <Routes>
      <Route element={<SimpleUiLayout />}>
        <Route element={<Navigate replace to="account" />} index />
        <Route element={<SimpleFeatureAccount account={account} />} path="account" />
        <Route element={<SimpleFeaturePlaceholder title={t(($) => $.navInvest)} />} path="invest" />
        <Route element={<SimpleFeaturePlaceholder title={t(($) => $.navTransactions)} />} path="transactions" />
        <Route element={<SimpleFeaturePlaceholder title={t(($) => $.navFims)} />} path="fims" />
        <Route element={<SimpleFeatureProfile account={account} />} path="profile" />
      </Route>
    </Routes>
  )
}
