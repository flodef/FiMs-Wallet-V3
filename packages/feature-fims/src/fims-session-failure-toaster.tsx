import { useTranslation } from '@workspace/i18n'
import { onFimsSessionFailure } from '@workspace/solana-client/fims-session'
import { toastError } from '@workspace/ui/lib/toast-error'
import { useEffect } from 'react'

// Makes silent signed-read failures visible exactly once per failed mint:
// the session module only notifies when the signing round-trip itself fails,
// so concurrent queries share the same failure and the same single toast.
export function FimsSessionFailureToaster() {
  const { t } = useTranslation('fims')
  useEffect(
    () =>
      onFimsSessionFailure((failure) => {
        toastError(t(($) => $.sessionFailure, { reason: failure.reason }))
      }),
    [t],
  )
  return null
}
