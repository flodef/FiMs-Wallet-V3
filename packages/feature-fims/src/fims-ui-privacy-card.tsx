import { isAddress } from '@solana/kit'
import { useQueryClient } from '@tanstack/react-query'
import { useAccountActive } from '@workspace/db-react/use-account-active'
import { useAccountReadSecretKey } from '@workspace/db-react/use-account-read-secret-key'
import { useAccountsLive } from '@workspace/db-react/use-accounts-live'
import { useBookmarkAccountLive } from '@workspace/db-react/use-bookmark-account-live'
import { useNetworkActive } from '@workspace/db-react/use-network-active'
import { useSetting } from '@workspace/db-react/use-setting'
import { useWalletFindUnique } from '@workspace/db-react/use-wallet-find-unique'
import { findLookalikeAddress } from '@workspace/feature-portfolio/data-access/find-lookalike-address'
import type { TokenBalance } from '@workspace/feature-portfolio/data-access/use-get-token-balances'
import { useTranslation } from '@workspace/i18n'
import { NATIVE_MINT } from '@workspace/solana-client/constants'
import {
  FIMS_DEMO_RECIPIENT,
  FIMS_TONTINE_RECIPIENT,
  FIMS_TREASURY_RECIPIENT,
} from '@workspace/solana-client/fims-known-recipients'
import { useGetTokenMetadataJupiter } from '@workspace/solana-client-react/use-get-token-metadata-jupiter'
import { Button } from '@workspace/ui/components/button'
import { Checkbox } from '@workspace/ui/components/checkbox'
import { Input } from '@workspace/ui/components/input'
import { Label } from '@workspace/ui/components/label'
import { UiCard } from '@workspace/ui/components/ui-card'
import { UiIcon } from '@workspace/ui/components/ui-icon'
import { UiWarning } from '@workspace/ui/components/ui-warning'
import { toastError } from '@workspace/ui/lib/toast-error'
import { useVaultStatus, useVaultUnlockDialog } from '@workspace/vault-react/vault-unlock-provider'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useFimsAddressBook, useFimsMember, useFimsTokens } from './data-access/use-fims.tsx'
import { useFimsCurrency } from './data-access/use-fims-currency.tsx'
import { useFimsRealized } from './data-access/use-fims-realized.tsx'
import { FIMS_DEMO_ADDRESS } from './fims-constants.ts'
import { getFimsFeeRate, getFimsTontineRate } from './fims-fee-config.ts'
import {
  createPrivacyKeypair,
  depositPrivacyAsset,
  type PrivacySnapshot,
  privacyRecipientRegistered,
  privacyTokenProgram,
  readPrivacySnapshot,
  registerPrivacyWallet,
  transferPrivacyAsset,
  withdrawPrivacyAsset,
} from './fims-privacy.ts'
import { computePrivacySendSplit, privacyRecipientStatus } from './fims-privacy-rules.ts'
import { fimsBasisKey } from './fims-realized.ts'

type PrivacyKeypair = Awaited<ReturnType<typeof createPrivacyKeypair>>

function decimalToBigInt(value: string, decimals: number): bigint | null {
  const trimmed = value.trim()
  if (!/^\d+(?:\.\d+)?$/u.test(trimmed)) return null
  const [whole, fraction = ''] = trimmed.split('.')
  if (fraction.length > decimals) return null
  return (
    BigInt(whole ?? '0') * 10n ** BigInt(decimals) +
    BigInt(`${fraction}${'0'.repeat(decimals)}`.slice(0, decimals) || '0')
  )
}

function bigIntToDecimal(value: bigint, decimals: number): string {
  if (decimals === 0) return value.toString()
  const whole = value / 10n ** BigInt(decimals)
  const fraction = `${value % 10n ** BigInt(decimals)}`.padStart(decimals, '0').replace(/0+$/u, '')
  return fraction ? `${whole}.${fraction}` : `${whole}`
}

interface AssetOption {
  decimals: number
  mint: string
  privateAmount: bigint
  publicAmount: bigint
  symbol: string
}

export function FimsUiPrivacyCard(props: { balances: TokenBalance[] }) {
  const network = useNetworkActive()
  const [enabled] = useSetting('privacyDevnetEnabled')
  if (enabled !== 'true' || network.type !== 'solana:devnet') return null
  return <FimsUiPrivacyCardInner {...props} />
}

function FimsUiPrivacyCardInner({ balances }: { balances: TokenBalance[] }) {
  const { t } = useTranslation('fims')
  const { t: tPortfolio } = useTranslation('portfolio')
  const queryClient = useQueryClient()
  const amountId = useId()
  const assetId = useId()
  const confirmId = useId()
  const recipientId = useId()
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
  const [selectedMint, setSelectedMint] = useState<string>(NATIVE_MINT)
  const [amountInput, setAmountInput] = useState('0.01')
  const [recipientInput, setRecipientInput] = useState('')
  const [recipientRegistered, setRecipientRegistered] = useState<boolean | null>(null)
  const [publicConfirmed, setPublicConfirmed] = useState(false)
  const [publicConfirmationStep, setPublicConfirmationStep] = useState(false)
  const [busy, setBusy] = useState<null | string>(null)
  const [lastSignature, setLastSignature] = useState<null | string>(null)
  const accounts = useAccountsLive() ?? []
  const bookmarks = useBookmarkAccountLive() ?? []
  const { member } = useFimsMember(account.publicKey, account)
  const fimsBook = useFimsAddressBook(member?.id, account)
  const tokens = useFimsTokens()
  const { rates } = useFimsCurrency()
  const { basis, isLoading: basisLoading } = useFimsRealized(member ?? null, account, network)
  const solUsdPrice = useGetTokenMetadataJupiter([NATIVE_MINT]).data?.find((item) => item.id === NATIVE_MINT)?.usdPrice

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

  const assets = useMemo(() => {
    const result = new Map<string, AssetOption>()
    for (const item of balances) {
      const current = result.get(item.mint) ?? {
        decimals: item.decimals,
        mint: item.mint,
        privateAmount: 0n,
        publicAmount: 0n,
        symbol: item.mint === NATIVE_MINT ? 'SOL' : (item.metadata?.symbol ?? `${item.mint.slice(0, 4)}…`),
      }
      current.publicAmount += item.balance
      result.set(item.mint, current)
    }
    for (const item of snapshot?.assets ?? []) {
      const current = result.get(item.mint) ?? {
        decimals: item.decimals,
        mint: item.mint,
        privateAmount: 0n,
        publicAmount: 0n,
        symbol: item.mint === NATIVE_MINT ? 'SOL' : `${item.mint.slice(0, 4)}…`,
      }
      current.privateAmount = item.amount
      result.set(item.mint, current)
    }
    return [...result.values()].sort((a, b) => a.symbol.localeCompare(b.symbol))
  }, [balances, snapshot?.assets])
  const selectedAsset = assets.find((item) => item.mint === selectedMint) ?? {
    decimals: 9,
    mint: NATIVE_MINT,
    privateAmount: 0n,
    publicAmount: 0n,
    symbol: 'SOL',
  }
  const amount = decimalToBigInt(amountInput, selectedAsset.decimals)
  const validRecipient = recipientInput.trim().length > 0 && isAddress(recipientInput.trim())
  const recipient = recipientInput.trim()
  const blocked = validRecipient && privacyRecipientStatus(recipient) === 'blocked'
  const split = useMemo(() => {
    const fimsToken = tokens.data?.find((token) => token.address === selectedAsset.mint)
    const publicBalance = balances.find((item) => item.mint === selectedAsset.mint)
    const usdPrice = selectedAsset.mint === NATIVE_MINT ? solUsdPrice : publicBalance?.metadata?.usdPrice
    const priceEur = fimsToken?.value ?? (usdPrice && usdPrice > 0 && rates.usd > 0 ? usdPrice / rates.usd : null)
    return computePrivacySendSplit({
      amount: amount ?? 0n,
      avgBuyEur: member ? (basis.get(fimsBasisKey(selectedAsset.mint)) ?? null) : null,
      feeRate: getFimsFeeRate(),
      networkType: network.type,
      priceEur,
      tontineRate: member ? getFimsTontineRate() : 0,
    })
  }, [amount, balances, basis, member, network.type, rates.usd, selectedAsset.mint, solUsdPrice, tokens.data])

  const lookalike = useMemo(
    () =>
      validRecipient
        ? findLookalikeAddress({
            destination: recipient,
            knownAddresses: [
              ...accounts.map((account) => account.publicKey),
              ...bookmarks.map((bookmark) => bookmark.address),
            ],
          })
        : null,
    [accounts, bookmarks, recipient, validRecipient],
  )
  const recipientLabel = useMemo(() => {
    if (!validRecipient) return null
    const own = accounts.find((item) => item.publicKey === recipient)
    if (own) return own.name
    const bookmark = bookmarks.find((item) => item.address === recipient)
    if (bookmark?.label) return bookmark.label
    const fimsEntry = (fimsBook.data ?? []).find((item) => item.address === recipient)
    if (fimsEntry) return fimsEntry.label
    const known: Record<string, string> = {
      [FIMS_DEMO_RECIPIENT]: tPortfolio(($) => $.sendConfirmRecipientDemo),
      [FIMS_TONTINE_RECIPIENT]: tPortfolio(($) => $.sendConfirmRecipientTontine),
      [FIMS_TREASURY_RECIPIENT]: tPortfolio(($) => $.sendConfirmRecipientTreasury),
    }
    return known[recipient] ?? null
  }, [accounts, bookmarks, fimsBook.data, recipient, tPortfolio, validRecipient])

  useEffect(() => {
    setRecipientRegistered(null)
    setPublicConfirmationStep(false)
    setPublicConfirmed(false)
    if (!validRecipient || blocked || !unlocked || !keypairRef.current) return
    const keypair = keypairRef.current
    let cancelled = false
    privacyRecipientRegistered(keypair, recipient)
      .then((registered) => {
        if (!cancelled) setRecipientRegistered(registered)
      })
      .catch(() => {
        if (!cancelled) setRecipientRegistered(null)
      })
    return () => {
      cancelled = true
    }
  }, [blocked, recipient, unlocked, validRecipient])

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

  async function tokenProgramIfNeeded(): Promise<string | undefined> {
    if (selectedAsset.mint === NATIVE_MINT || !keypairRef.current) return undefined
    return await privacyTokenProgram(keypairRef.current, selectedAsset.mint)
  }

  async function action(kind: 'deposit' | 'register' | 'transfer' | 'withdraw') {
    const keypair = keypairRef.current
    if (!keypair) return
    if ((kind === 'deposit' || kind === 'withdraw' || kind === 'transfer') && (!amount || amount <= 0n)) {
      toastError(new Error('invalid amount'))
      return
    }
    if (kind === 'transfer') {
      if (!validRecipient || blocked) return
      if (recipientRegistered === false && !publicConfirmed) {
        setPublicConfirmationStep(true)
        return
      }
    }
    setBusy(kind)
    try {
      const splTokenProgram = await tokenProgramIfNeeded()
      const result =
        kind === 'register'
          ? await registerPrivacyWallet(keypair)
          : kind === 'deposit'
            ? await depositPrivacyAsset(keypair, {
                amount: amount ?? 0n,
                asset: selectedAsset.mint,
                ...(splTokenProgram === undefined ? {} : { splTokenProgram }),
              })
            : kind === 'withdraw'
              ? await withdrawPrivacyAsset(keypair, {
                  amount: amount ?? 0n,
                  asset: selectedAsset.mint,
                  ...(splTokenProgram === undefined ? {} : { splTokenProgram }),
                })
              : await transferPrivacyAsset(keypair, {
                  amount: amount ?? 0n,
                  asset: selectedAsset.mint,
                  publicWithdrawalConfirmed: publicConfirmed,
                  recipient,
                  ...(splTokenProgram === undefined ? {} : { splTokenProgram }),
                })
      setSnapshot(result.snapshot)
      setLastSignature(result.signature)
      setPublicConfirmationStep(false)
      setPublicConfirmed(false)
      void queryClient.invalidateQueries({ queryKey: ['getBalance', network.endpoint, account.publicKey] })
      void queryClient.invalidateQueries({ queryKey: ['getTokenAccounts', network.endpoint, account.publicKey] })
    } catch (error) {
      toastError(error)
    } finally {
      setBusy(null)
    }
  }

  if (!eligible || account.publicKey === FIMS_DEMO_ADDRESS) {
    return (
      <UiCard title={t(($) => $.privacyTitle)}>
        <p className="text-muted-foreground text-sm">
          {account.publicKey === FIMS_DEMO_ADDRESS ? t(($) => $.demoSendBlocked) : t(($) => $.privacyIneligible)}
        </p>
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
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor={assetId}>{t(($) => $.privacyAsset)}</Label>
                <select
                  className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm"
                  id={assetId}
                  onChange={(event) => setSelectedMint(event.target.value)}
                  value={selectedAsset.mint}
                >
                  {assets.map((asset) => (
                    <option key={asset.mint} value={asset.mint}>
                      {asset.symbol}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-2">
                <Label htmlFor={amountId}>{t(($) => $.privacyAmount)}</Label>
                <Input
                  id={amountId}
                  inputMode="decimal"
                  onChange={(event) => setAmountInput(event.target.value)}
                  value={amountInput}
                />
              </div>
            </div>
            <div className="grid gap-2 text-sm sm:grid-cols-2">
              <div>
                {t(($) => $.privacyPublicBalance)}:{' '}
                {bigIntToDecimal(selectedAsset.publicAmount, selectedAsset.decimals)} {selectedAsset.symbol}
              </div>
              <div>
                {t(($) => $.privacyBalance)}: {bigIntToDecimal(selectedAsset.privateAmount, selectedAsset.decimals)}{' '}
                {selectedAsset.symbol}
              </div>
            </div>
            <div className="text-sm">
              {t(($) => $.privacyStatus)}:{' '}
              {snapshot?.registered ? t(($) => $.privacyRegistered) : t(($) => $.privacyNotRegistered)}
            </div>
            {!snapshot?.registered ? (
              <Button disabled={busy !== null} onClick={() => void action('register')}>
                {busy === 'register' ? t(($) => $.privacyLoading) : t(($) => $.privacyCreate)}
              </Button>
            ) : (
              <>
                <div className="flex flex-wrap gap-2">
                  <Button disabled={busy !== null} onClick={() => void action('deposit')}>
                    {busy === 'deposit' ? t(($) => $.privacyLoading) : t(($) => $.privacyDeposit)}
                  </Button>
                  <Button disabled={busy !== null} onClick={() => void action('withdraw')} variant="secondary">
                    {busy === 'withdraw' ? t(($) => $.privacyLoading) : t(($) => $.privacyWithdraw)}
                  </Button>
                </div>
                <div className="space-y-3 border-t pt-3">
                  <div className="space-y-2">
                    <Label htmlFor={recipientId}>{t(($) => $.privacyRecipient)}</Label>
                    <Input
                      id={recipientId}
                      onChange={(event) => setRecipientInput(event.target.value)}
                      placeholder={t(($) => $.privacyRecipientPlaceholder)}
                      value={recipientInput}
                    />
                    {recipientLabel ? <p className="text-muted-foreground text-sm">{recipientLabel}</p> : null}
                    {lookalike ? <UiWarning>{tPortfolio(($) => $.sendConfirmAddressLookalike)}</UiWarning> : null}
                    {validRecipient && !lookalike && !recipientLabel ? (
                      <UiWarning>{tPortfolio(($) => $.sendConfirmUnknownRecipient)}</UiWarning>
                    ) : null}
                    {validRecipient && recipient === FIMS_DEMO_RECIPIENT ? (
                      <UiWarning>{tPortfolio(($) => $.sendConfirmRecipientDemoWarning)}</UiWarning>
                    ) : null}
                    {blocked ? <UiWarning>{t(($) => $.privacyBlockedRecipient)}</UiWarning> : null}
                    {validRecipient && recipientRegistered !== null ? (
                      <p className="text-muted-foreground text-sm">
                        {recipientRegistered
                          ? t(($) => $.privacyRecipientRegistered)
                          : t(($) => $.privacyRecipientUnregistered)}
                      </p>
                    ) : null}
                    {member && basisLoading ? <UiWarning>{t(($) => $.gainCheckPending)}</UiWarning> : null}
                  </div>
                  <div className="grid gap-1 text-sm">
                    <div>
                      {t(($) => $.privacySplitDestination)}:{' '}
                      {bigIntToDecimal(split.destination, selectedAsset.decimals)} {selectedAsset.symbol}
                    </div>
                    <div>
                      {t(($) => $.privacySplitTontine)}: {bigIntToDecimal(split.tontine, selectedAsset.decimals)}{' '}
                      {selectedAsset.symbol}
                    </div>
                    <div>
                      {t(($) => $.privacySplitFee)}: {bigIntToDecimal(split.fee, selectedAsset.decimals)}{' '}
                      {selectedAsset.symbol}
                    </div>
                  </div>
                  {publicConfirmationStep && recipientRegistered === false ? (
                    <div className="space-y-2 rounded-md border border-yellow-500 p-3">
                      <UiWarning>{t(($) => $.privacyPublicConfirmWarning)}</UiWarning>
                      <div className="flex items-center gap-2">
                        <Checkbox
                          checked={publicConfirmed}
                          id={confirmId}
                          onCheckedChange={(value) => setPublicConfirmed(value === true)}
                        />
                        <Label className="font-normal text-sm" htmlFor={confirmId}>
                          {t(($) => $.privacyPublicConfirmCheckbox)}
                        </Label>
                      </div>
                    </div>
                  ) : null}
                  <Button
                    disabled={
                      busy !== null ||
                      !validRecipient ||
                      blocked ||
                      recipientRegistered === null ||
                      (member !== null && basisLoading)
                    }
                    onClick={() => void action('transfer')}
                  >
                    {busy === 'transfer'
                      ? t(($) => $.privacyLoading)
                      : publicConfirmationStep
                        ? t(($) => $.privacyConfirmPublicSend)
                        : t(($) => $.privacySend)}
                  </Button>
                </div>
              </>
            )}
            {lastSignature ? (
              <div className="break-all text-muted-foreground text-sm">
                {t(($) => $.privacyLastSignature)}: {lastSignature}
              </div>
            ) : null}
            {snapshot?.history.length ? (
              <div className="space-y-1">
                <div className="font-medium text-sm">{t(($) => $.privacyHistory)}</div>
                {snapshot.history.slice(0, 8).map((row) => {
                  const rowAsset = assets.find((asset) => asset.mint === row.asset) ?? selectedAsset
                  return (
                    <div
                      className="break-all text-muted-foreground text-sm"
                      key={`${row.signature}-${row.kind}-${row.amount}`}
                    >
                      {row.kind} · {row.direction} · {bigIntToDecimal(row.amount, rowAsset.decimals)} {rowAsset.symbol}{' '}
                      · {row.signature}
                    </div>
                  )
                })}
              </div>
            ) : null}
          </>
        )}
      </div>
    </UiCard>
  )
}
