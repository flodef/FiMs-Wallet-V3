import { useQueryClient } from '@tanstack/react-query'
import type { Account } from '@workspace/db/account/account'
import { useAccountActive } from '@workspace/db-react/use-account-active'
import { useAccountMessageSigner } from '@workspace/db-react/use-account-message-signer'
import { fimsSessionToken, fimsStoredSessionToken, getFimsSessionFailure } from '@workspace/solana-client/fims-session'
import { useEffect } from 'react'
import { useFimsEndpoint } from './data-access/use-fims.tsx'

// Expert-mode convenience: beginners never see this (simple mode sign-in is
// an explicit button), but power users expect the API session to establish
// itself. Runs OUTSIDE any query, once per account per boot: reads never
// depend on it, so a dismissed or wedged prompt degrades to anonymous data
// instead of freezing pages. Failures surface through the session toaster.
const attempted = new Set<string>()

export function FimsExpertAutoSignIn() {
  const account: Account | null | undefined = useAccountActive()
  const apiEndpoint = useFimsEndpoint()
  const messageSigner = useAccountMessageSigner()
  const queryClient = useQueryClient()

  useEffect(() => {
    if (!account?.publicKey || account.type === 'Watched') return
    const key = `${apiEndpoint}|${account.publicKey}`
    if (attempted.has(key)) return
    if (fimsStoredSessionToken(apiEndpoint, account.publicKey)) return
    if (getFimsSessionFailure(apiEndpoint, account.publicKey)) return
    attempted.add(key)
    void (async () => {
      try {
        const signer = await messageSigner(account)
        await fimsSessionToken(apiEndpoint, signer)
        await queryClient.invalidateQueries({ queryKey: ['fims'] })
      } catch {
        // Rejected/cancelled prompts are recorded by the session module and
        // surfaced once by the failure toaster — reads carry on anonymously.
      }
    })()
  }, [account, apiEndpoint, messageSigner, queryClient])

  return null
}
