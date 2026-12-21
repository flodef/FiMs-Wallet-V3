import { useAccountActive } from '@workspace/db-react/use-account-active'
import { useIsAdmin } from '@workspace/db-react/use-is-admin'
import { useNetworkActive } from '@workspace/db-react/use-network-active'
import { useTranslation } from '@workspace/i18n'
import { Alert, AlertDescription } from '@workspace/ui/components/alert'
import { UiPage } from '@workspace/ui/components/ui-page'
import { UiTabRoutes } from '@workspace/ui/components/ui-tab-routes'
import { useFimsHealth, useFimsMember } from './data-access/use-fims.tsx'
import { useSnsResolveDomain } from './data-access/use-sns-domain.tsx'
import { FIMS_AUDIT_URL, FIMS_TREASURY_ADDRESS, FIMS_TREASURY_DOMAIN } from './fims-constants.ts'
import { FimsFeatureAdmin } from './fims-feature-admin.tsx'
import { FimsFeatureCommunity } from './fims-feature-community.tsx'
import { FimsFeatureEarn } from './fims-feature-earn.tsx'
import { FimsFeatureLearn } from './fims-feature-learn.tsx'
import { FimsFeatureMeetings } from './fims-feature-meetings.tsx'
import { FimsFeatureMember } from './fims-feature-member.tsx'
import { FimsFeatureMultisig } from './fims-feature-multisig.tsx'
import { FimsFeatureSwap } from './fims-feature-swap.tsx'
import { FimsFeatureTontine } from './fims-feature-tontine.tsx'
import { FimsFeatureVotes } from './fims-feature-votes.tsx'

export default function FimsRoutes() {
  const { t } = useTranslation('fims')
  const account = useAccountActive()
  const network = useNetworkActive()
  const isAdmin = useIsAdmin()
  const { member } = useFimsMember(account.publicKey, account, !isAdmin)
  const health = useFimsHealth()
  return (
    <UiPage>
      {health.data?.degraded ? (
        <Alert className="mb-4" variant="warning">
          <AlertDescription>{t(($) => $.degradedBanner)}</AlertDescription>
        </Alert>
      ) : null}
      <UiTabRoutes
        basePath="/fims"
        className="mb-4 items-center lg:mb-6"
        // Account, swap and community have dedicated bottom-nav entries;
        // the Plus hub opens on its first otherwise-unreachable section.
        redirectPath="tontine"
        tabs={[
          {
            element: <FimsFeatureMember account={account} />,
            label: t(($) => $.tabAccount),
            path: 'account',
          },
          {
            element: <FimsFeatureSwap account={account} />,
            label: t(($) => $.tabSwap),
            path: 'swap',
          },
          {
            element: <FimsFeatureEarn account={account} />,
            label: t(($) => $.tabEarn),
            path: 'earn',
          },
          {
            element: <FimsFeatureCommunity />,
            label: t(($) => $.tabCommunity),
            path: 'community',
          },
          // The route stays mounted even while member resolution is loading so
          // a reload on /fims/meetings does not bounce away; only members and
          // admins see the tab or any content.
          {
            element: isAdmin || member ? <FimsFeatureMeetings account={account} /> : null,
            hidden: !(isAdmin || member),
            label: t(($) => $.tabMeetings),
            path: 'meetings',
          },
          {
            element: <FimsFeatureTontine account={account} />,
            label: t(($) => $.tabTontine),
            path: 'tontine',
          },
          {
            element: <FimsFeatureVotes account={account} />,
            label: t(($) => $.tabVotes),
            path: 'votes',
          },
          {
            element: <FimsFeatureMultisig account={account} />,
            label: t(($) => $.tabMultisig),
            path: 'multisig',
          },
          {
            element: <FimsFeatureLearn />,
            label: t(($) => $.tabLearn),
            path: 'learn',
          },
          // Admin-only ledger console — the API enforces the allowlist too;
          // the tab just stays hidden for members.
          ...(isAdmin
            ? [
                {
                  element: <FimsFeatureAdmin account={account} network={network} />,
                  label: t(($) => $.tabAdmin),
                  path: 'admin',
                },
              ]
            : []),
        ]}
      />
      <p className="mt-6 text-center text-muted-foreground text-xs">{t(($) => $.disclaimer)}</p>
      <FimsAuditLink />
    </UiPage>
  )
}

// Public audit view of the treasury on Jupiter. The .sol name is only shown
// when the on-chain SNS record actually resolves to the treasury address.
function FimsAuditLink() {
  const { t } = useTranslation('fims')
  const owner = useSnsResolveDomain(FIMS_TREASURY_DOMAIN)
  return (
    <p className="mt-2 text-center text-muted-foreground text-xs">
      <a className="underline hover:opacity-80" href={FIMS_AUDIT_URL} rel="noreferrer" target="_blank">
        {t(($) => $.auditLink)}
        {owner.data === FIMS_TREASURY_ADDRESS ? ` — ${FIMS_TREASURY_DOMAIN}` : ''}
      </a>
    </p>
  )
}
