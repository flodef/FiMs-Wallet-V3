import { useAccountActive } from '@workspace/db-react/use-account-active'
import { useAccountReadSecretKey } from '@workspace/db-react/use-account-read-secret-key'
import { useNetworkActive } from '@workspace/db-react/use-network-active'
import { useSetting } from '@workspace/db-react/use-setting'
import { useWalletFindUnique } from '@workspace/db-react/use-wallet-find-unique'
import { useTranslation } from '@workspace/i18n'
import { Button } from '@workspace/ui/components/button'
import { Input } from '@workspace/ui/components/input'
import { Label } from '@workspace/ui/components/label'
import { UiCard } from '@workspace/ui/components/ui-card'
import { UiIcon } from '@workspace/ui/components/ui-icon'
import { toastError } from '@workspace/ui/lib/toast-error'
import { useVaultStatus, useVaultUnlockDialog } from '@workspace/vault-react/vault-unlock-provider'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import {
  createPrivacyKeypair,
  depositPrivacySol,
  type PrivacySnapshot,
  readPrivacySnapshot,
  registerPrivacyWallet,
  withdrawPrivacySol,
} from './fims-privacy.ts'

type PrivacyKeypair = Awaited<ReturnType<typeof createPrivacyKeypair>>

const LAMPORTS_PER_SOL = 1_000_000_000n

function parseSol(value: string): bigint | null {
  if (!/^\d+(?:\.\d{1,9})?$/u.test(value.trim())) return null
  const [whole, fraction = ''] = value.trim().split('.')
  return BigInt(whole ?? '0') * LAMPORTS_PER_SOL + BigInt(`${fraction}000000000`.slice(0, 9))
}

function formatSol(value: bigint): string {
  const whole = value / LAMPORTS_PER_SOL
  const fraction = `${value % LAMPORTS_PER_SOL}`.padStart(9, '0').replace(/0+$/u, '')
  return fraction ? `${whole}.${fraction}` : `${whole}`
}

export function FimsUiPrivacyCard() {
  const { t } = useTranslation('fims')
  const amountId = useId()
  const account = useAccountActive()
  const network = useNetworkActive()
  const wallet = useWalletFindUnique({ id: account.walletId })
  const [enabled] = useSetting('privacyDevnetEnabled')
  const { requestUnlock } = useVaultUnlockDialog()
  const vaultStatus = useVaultStatus()
  const readSecretKey = useAccountReadSecretKey()
  const keypairRef = useRef<null | PrivacyKeypair>(null)
  const [unlocked, setUnlocked] = useState(false)
  const [snapshot, setSnapshot] = useState<null | PrivacySnapshot>(null)
  const [amountInput, setAmountInput] = useState('0.01')
  const [busy, setBusy] = useState<null | string>(null)
  const [lastSignature, setLastSignature] = useState<null | string>(null)

  const eligible = account.type === 'Derived' || account.type === 'Imported'
  const visible = enabled === 'true' && network.type === 'solana:devnet'

  const clearKeys = useCallback(() => {
    keypairRef.current?.destroy()
    keypairRef.current = null
    setUnlocked(false)
    setSnapshot(null)
  }, [])

  useEffect(() => clearKeys, [clearKeys])
  useEffect(() => {
    if (vaultStatus.data && !vaultStatus.data.isUnlocked) clearKeys()
  }, [vaultStatus.data, clearKeys])

  if (!visible) return null

  async function unlock() {
    if (!wallet) return
    setBusy('unlock')
    try {
      const granted = await requestUnlock({ mode: wallet.protectionMode, reason: 'generic', walletId: wallet.id })
      if (!granted) return
      const secret = await readSecretKey.mutateAsync({ id: account.id })
      if (!secret) throw new Error('missing secret key')
      keypairRef.current?.destroy()
      const keypair = await createPrivacyKeypair(secret)
      keypairRef.current = keypair
      setUnlocked(true)
      setSnapshot(await readPrivacySnapshot(keypair))
    } catch (error) {
      clearKeys()
      toastError(error)
    } finally {
      setBusy(null)
    }
  }

  async function action(kind: 'deposit' | 'register' | 'withdraw') {
    const keypair = keypairRef.current
    if (!keypair) return
    setBusy(kind)
    try {
      const amount = parseSol(amountInput)
      if ((kind === 'deposit' || kind === 'withdraw') && (!amount || amount <= 0n)) {
        throw new Error('invalid amount')
      }
      const result =
        kind === 'register'
          ? await registerPrivacyWallet(keypair)
          : kind === 'deposit'
            ? await depositPrivacySol(keypair, amount ?? 0n)
            : await withdrawPrivacySol(keypair, amount ?? 0n)
      setSnapshot(result.snapshot)
      setLastSignature(result.signature)
    } catch (error) {
      toastError(error)
    } finally {
      setBusy(null)
    }
  }

  if (!eligible) {
    return (
      <UiCard title={t(($) => $.privacyTitle)}>
        <p className="text-muted-foreground text-sm">{t(($) => $.privacyIneligible)}</p>
      </UiCard>
    )
  }

  return (
    <UiCard title={t(($) => $.privacyTitle)}>
      <div className="space-y-4">
        <p className="text-muted-foreground text-sm">{t(($) => $.privacyDescription)}</p>
        {!unlocked ? (
          <Button disabled={busy !== null} onClick={() => void unlock()}>
            <UiIcon icon="key" />
            {busy === 'unlock' ? t(($) => $.privacyLoading) : t(($) => $.privacyUnlock)}
          </Button>
        ) : (
          <>
            <div className="grid gap-2 sm:grid-cols-2">
              <div>
                <div className="text-muted-foreground text-sm">{t(($) => $.privacyBalance)}</div>
                <div className="font-semibold text-lg">{formatSol(snapshot?.solBalance ?? 0n)} SOL</div>
              </div>
              <div>
                <div className="text-muted-foreground text-sm">{t(($) => $.privacyStatus)}</div>
                <div className="font-semibold text-lg">
                  {snapshot?.registered ? t(($) => $.privacyRegistered) : t(($) => $.privacyNotRegistered)}
                </div>
              </div>
            </div>
            {!snapshot?.registered ? (
              <Button disabled={busy !== null} onClick={() => void action('register')}>
                {busy === 'register' ? t(($) => $.privacyLoading) : t(($) => $.privacyCreate)}
              </Button>
            ) : (
              <div className="space-y-3">
                <div className="space-y-2">
                  <Label htmlFor={amountId}>{t(($) => $.privacyAmount)}</Label>
                  <Input
                    className="max-w-40"
                    id={amountId}
                    inputMode="decimal"
                    onChange={(event) => setAmountInput(event.target.value)}
                    value={amountInput}
                  />
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button disabled={busy !== null} onClick={() => void action('deposit')}>
                    {busy === 'deposit' ? t(($) => $.privacyLoading) : t(($) => $.privacyDeposit)}
                  </Button>
                  <Button disabled={busy !== null} onClick={() => void action('withdraw')} variant="secondary">
                    {busy === 'withdraw' ? t(($) => $.privacyLoading) : t(($) => $.privacyWithdraw)}
                  </Button>
                </div>
                <p className="text-muted-foreground text-sm">{t(($) => $.privacySelfOnly)}</p>
              </div>
            )}
            {lastSignature ? (
              <div className="break-all text-muted-foreground text-sm">
                {t(($) => $.privacyLastSignature)}: {lastSignature}
              </div>
            ) : null}
            {snapshot?.history.length ? (
              <div className="space-y-1">
                <div className="font-medium text-sm">{t(($) => $.privacyHistory)}</div>
                {snapshot.history.slice(0, 8).map((row) => (
                  <div className="break-all text-muted-foreground text-sm" key={row.signature}>
                    {row.kind} · {row.direction} · {formatSol(row.amount)} SOL · {row.signature}
                  </div>
                ))}
              </div>
            ) : null}
          </>
        )}
      </div>
    </UiCard>
  )
}
