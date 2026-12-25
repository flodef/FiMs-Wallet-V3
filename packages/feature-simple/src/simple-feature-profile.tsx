import { useAccountSetActive } from '@workspace/db-react/use-account-set-active'
import { useAccountsLive } from '@workspace/db-react/use-accounts-live'
import { useSetting } from '@workspace/db-react/use-setting'
import {
  useFimsAddressBook,
  useFimsAddressBookCreate,
  useFimsAddressBookDelete,
  useFimsUsers,
  useFimsUserUpdate,
} from '@workspace/feature-fims/data-access/use-fims'
import { useFimsCurrency } from '@workspace/feature-fims/data-access/use-fims-currency'
import type { FimsAddressBookType } from '@workspace/feature-fims/fims-api'
import { getFimsTontineRate } from '@workspace/feature-fims/fims-fee-config'
import { getFimsTransactionType } from '@workspace/feature-fims/fims-transaction-type'
import { i18n, LANGUAGE_AUTO, resolveLanguage, useSupportedLanguages, useTranslation } from '@workspace/i18n'
import { Button } from '@workspace/ui/components/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@workspace/ui/components/select'
import { Skeleton } from '@workspace/ui/components/skeleton'
import { UiIcon } from '@workspace/ui/components/ui-icon'
import { UiLoader } from '@workspace/ui/components/ui-loader'
import { ellipsify } from '@workspace/ui/lib/ellipsify'
import { toastError } from '@workspace/ui/lib/toast-error'
import { toastSuccess } from '@workspace/ui/lib/toast-success'
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { useSimpleAccount } from './simple-shell.tsx'
import { SimpleUiAvatar } from './simple-ui-avatar.tsx'
import { useSimplePortfolio } from './use-simple-portfolio.ts'
import { useUiModeSwitch } from './use-ui-mode.tsx'

// cspell:ignore informations Annuaire

// Profile: the v1 « Mes informations » + member directory, the multi-wallet
// list, the withdrawal address book (CEX) and the beginner settings. The
// identity header total is the exact same derivation as the account page
// through the shared useSimplePortfolio hook.
export function SimpleFeatureProfile() {
  const account = useSimpleAccount()
  const { t } = useTranslation('simple')
  const { format } = useFimsCurrency()
  const switchMode = useUiModeSwitch()
  const portfolio = useSimplePortfolio(account)
  const [privacySetting] = useSetting('fimsPrivacyHidden')
  const hidden = privacySetting === 'true'

  async function copyAddress() {
    await navigator.clipboard.writeText(account.publicKey)
    toastSuccess(t(($) => $.profileCopied))
  }

  return (
    <div className="flex flex-col gap-6 p-4">
      <header className="flex items-center gap-3">
        <SimpleUiAvatar name={portfolio.member?.name ?? account.name ?? '?'} size="lg" />
        <div className="flex min-w-0 flex-col">
          <p className="truncate font-semibold text-lg">{portfolio.member?.name ?? account.name}</p>
          <button
            className="flex items-center gap-1 text-muted-foreground text-sm transition-colors hover:text-foreground"
            onClick={copyAddress}
            type="button"
          >
            <span className="tabular-nums">{ellipsify(account.publicKey)}</span>
            <UiIcon className="h-3.5 w-3.5" icon="copy" />
          </button>
        </div>
        {portfolio.member && portfolio.summary.data ? (
          <div className="ml-auto flex flex-col items-end">
            <span className="sr-only">{t(($) => $.accountTotal)}</span>
            <p className="font-semibold text-2xl tabular-nums">{hidden ? '•••' : format(portfolio.displayedTotal)}</p>
          </div>
        ) : null}
      </header>

      {portfolio.member ? <ProfileMemberInfo /> : null}
      {portfolio.member ? <ProfileDirectory /> : null}
      {portfolio.member ? <ProfileWallets /> : null}
      {portfolio.member ? <ProfileAddressBook /> : null}
      <ProfileSettings />

      <section className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4">
        <div className="flex flex-col gap-1">
          <h2 className="font-semibold text-base">{t(($) => $.profileExpertTitle)}</h2>
          <p className="text-muted-foreground text-sm">{t(($) => $.profileExpertBody)}</p>
        </div>
        <Button onClick={() => void switchMode('expert')} variant="outline">
          {t(($) => $.profileExpertAction)}
        </Button>
      </section>
    </div>
  )
}

function Row({ label, value, valueClass }: { label: string; value: React.ReactNode; valueClass?: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-muted-foreground text-sm">{label}</span>
      <span className={`text-right font-medium text-sm tabular-nums ${valueClass ?? ''}`}>{value}</span>
    </div>
  )
}

// ─── Mes informations — the v1 users-page card ──────────────────────────────
function ProfileMemberInfo() {
  const account = useSimpleAccount()
  const { t } = useTranslation('simple')
  const { format } = useFimsCurrency()
  const portfolio = useSimplePortfolio(account)
  const member = portfolio.member
  const userUpdate = useFimsUserUpdate(account, member?.id ?? 0)
  const [optimisticPublic, setOptimisticPublic] = useState<boolean | null>(null)

  const isPublic = optimisticPublic ?? member?.isPublic ?? false

  // v1 donations math: pure donation rows carry the gift in `movement`; the
  // remaining-to-donate line is the tontine share of profits minus what was
  // already given — shown only while something is owed (same as v1).
  const donations = useMemo(() => {
    const rows = portfolio.transactions.data
    if (!rows || rows.length === 0) return null
    let donated = 0
    for (const row of rows) {
      if (getFimsTransactionType(row) === 'donation') donated += row.movement
    }
    return donated
  }, [portfolio.transactions.data])

  const profit = portfolio.summary.data?.profit ?? null
  const tontineRate = getFimsTontineRate()
  const donationRatio = donations !== null && profit !== null && profit > 0 ? donations / profit : 0
  const remaining = profit !== null && donations !== null ? profit * tontineRate - donations : null
  const belowThreshold = profit !== null && profit > 0 && donationRatio < tontineRate

  // Member since: the oldest ledger row (or history point) — the sheet
  // fallback covers the whole history, so this works in degraded mode too.
  const memberSinceDays = useMemo(() => {
    const dates: number[] = []
    for (const row of portfolio.transactions.data ?? []) {
      const time = new Date(row.date).getTime()
      if (!Number.isNaN(time)) dates.push(time)
    }
    for (const point of portfolio.historic.data ?? []) {
      const time = new Date(point.date).getTime()
      if (!Number.isNaN(time)) dates.push(time)
    }
    if (!dates.length) return null
    return Math.max(0, (Date.now() - Math.min(...dates)) / 86_400_000)
  }, [portfolio.transactions.data, portfolio.historic.data])

  async function toggleVisibility(value: boolean) {
    if (!member) return
    setOptimisticPublic(value)
    try {
      await userUpdate.mutateAsync({ isPublic: value })
    } catch (error) {
      setOptimisticPublic(null)
      toastError(error)
    }
  }

  if (!member) return null

  return (
    <section className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4">
      <h2 className="font-semibold text-base">{t(($) => $.profileInfoTitle)}</h2>

      <div className="flex items-center justify-between gap-3">
        <span className="text-muted-foreground text-sm">{t(($) => $.profileVisibility)}</span>
        <button
          aria-checked={isPublic}
          aria-label={t(($) => $.profileVisibility)}
          className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${isPublic ? 'bg-green-500' : 'bg-muted'}`}
          disabled={userUpdate.isPending}
          onClick={() => void toggleVisibility(!isPublic)}
          role="switch"
          type="button"
        >
          <span
            className={`absolute top-0.5 size-5 rounded-full bg-white shadow transition-all ${isPublic ? 'left-[22px]' : 'left-0.5'}`}
          />
        </button>
      </div>
      <p className="-mt-1 text-muted-foreground text-xs">
        {isPublic ? t(($) => $.profileVisibilityPublic) : t(($) => $.profileVisibilityPrivate)}
      </p>

      {memberSinceDays !== null ? (
        <Row label={t(($) => $.profileMemberSince)} value={<DurationDays days={memberSinceDays} />} />
      ) : null}

      {donations !== null ? (
        <Row
          label={t(($) => $.profileDonated)}
          value={
            <>
              {format(donations)}
              {donationRatio > 0 ? ` (${(donationRatio * 100).toFixed(1)}%)` : ''}
            </>
          }
          valueClass={belowThreshold ? 'text-red-500' : 'text-green-600 dark:text-green-400'}
        />
      ) : null}

      {belowThreshold && remaining !== null && remaining > 0 ? (
        <div className="flex flex-col gap-1">
          <Row label={t(($) => $.profileRemaining)} value={format(remaining)} valueClass="font-semibold" />
          <p className="text-muted-foreground text-xs">
            {t(($) => $.profileRemainingHint, { rate: Math.round(tontineRate * 100) })}
          </p>
        </div>
      ) : null}
    </section>
  )
}

function DurationDays({ days }: { days: number }) {
  const { t } = useTranslation('simple')
  const years = Math.floor(days / 365)
  const months = Math.floor((days % 365) / 30)
  if (years > 0) {
    return (
      <>
        {t(($) => $.assetDurationYear, { count: years })}
        {months > 0 ? ` ${t(($) => $.assetDurationAnd)} ${t(($) => $.assetDurationMonth, { count: months })}` : ''}
      </>
    )
  }
  if (months > 0) return <>{t(($) => $.assetDurationMonth, { count: months })}</>
  return <>{t(($) => $.assetDurationDay, { count: Math.max(1, Math.floor(days)) })}</>
}

// ─── Annuaire — the v1 member directory, gated on own visibility ────────────
function ProfileDirectory() {
  const account = useSimpleAccount()
  const { t } = useTranslation('simple')
  const portfolio = useSimplePortfolio(account)
  const users = useFimsUsers()
  const [search, setSearch] = useState('')
  const member = portfolio.member

  const visibleMembers = useMemo(() => {
    const list = (users.data ?? []).filter((user) => user.isPublic || user.id === member?.id)
    const query = search.trim().toLowerCase()
    const filtered = query ? list.filter((user) => user.name.toLowerCase().includes(query)) : list
    return [...filtered].sort((a, b) =>
      a.id === member?.id ? -1 : b.id === member?.id ? 1 : a.name.localeCompare(b.name),
    )
  }, [member?.id, search, users.data])

  if (!member) return null

  return (
    <section className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4">
      <h2 className="font-semibold text-base">{t(($) => $.profileDirectoryTitle)}</h2>

      {!member.isPublic ? (
        <p className="text-muted-foreground text-sm">{t(($) => $.profileDirectoryGated)}</p>
      ) : (
        <>
          <div className="flex items-center gap-2 rounded-xl border px-3 py-2">
            <UiIcon className="size-4 shrink-0 text-muted-foreground" icon="search" />
            <input
              className="w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground/60"
              onChange={(event) => setSearch(event.target.value)}
              placeholder={t(($) => $.profileDirectorySearch)}
              type="text"
              value={search}
            />
          </div>

          {users.isLoading ? (
            <div className="flex flex-col gap-2">
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-full" />
            </div>
          ) : visibleMembers.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t(($) => $.profileDirectoryEmpty)}</p>
          ) : (
            <ul className="flex flex-col divide-y">
              {visibleMembers.map((user) => (
                <li className="flex items-center gap-3 py-2" key={user.id}>
                  <SimpleUiAvatar name={user.name} size="md" />
                  <span className="min-w-0 flex-1 truncate font-medium text-sm">
                    {user.name}
                    {user.id === member.id ? (
                      <span className="text-muted-foreground"> · {t(($) => $.profileDirectoryYou)}</span>
                    ) : null}
                  </span>
                  <button
                    aria-label={t(($) => $.profileCopyAddress)}
                    className="flex items-center gap-1 text-muted-foreground text-xs transition-colors hover:text-foreground"
                    onClick={async () => {
                      await navigator.clipboard.writeText(user.address)
                      toastSuccess(t(($) => $.profileCopied))
                    }}
                    type="button"
                  >
                    <span className="tabular-nums">{ellipsify(user.address, 4)}</span>
                    <UiIcon className="size-3.5" icon="copy" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  )
}

// ─── Wallets — the app's own accounts: switch active, add through onboarding
function ProfileWallets() {
  const account = useSimpleAccount()
  const { t } = useTranslation('simple')
  const accounts = useAccountsLive()
  const setActive = useAccountSetActive()
  const navigate = useNavigate()
  const portfolio = useSimplePortfolio(account)
  const linked = new Set(portfolio.member?.addresses ?? [])

  async function activate(id: string) {
    try {
      await setActive.mutateAsync({ id })
    } catch (error) {
      toastError(error)
    }
  }

  return (
    <section className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4">
      <h2 className="font-semibold text-base">{t(($) => $.profileWalletsTitle)}</h2>
      <ul className="flex flex-col divide-y">
        {accounts.map((item) => {
          const isActive = item.id === account.id
          return (
            <li className="flex items-center gap-2 py-2" key={item.id}>
              <UiIcon className="size-4 shrink-0 text-muted-foreground" icon="wallet" />
              <button
                className="flex min-w-0 flex-1 flex-col text-left disabled:cursor-default"
                disabled={isActive}
                onClick={() => activate(item.id)}
                type="button"
              >
                <span className="truncate font-medium text-sm">{item.name}</span>
                <span className="text-muted-foreground text-xs tabular-nums">{ellipsify(item.publicKey, 6)}</span>
              </button>
              {linked.has(item.publicKey) ? (
                <span className="rounded-full bg-green-500/10 px-2 py-0.5 text-green-600 text-xs dark:text-green-400">
                  FiMs
                </span>
              ) : null}
              {isActive ? (
                <span className="rounded-full bg-primary/10 px-2 py-0.5 text-primary text-xs">
                  {t(($) => $.profileWalletCurrent)}
                </span>
              ) : (
                <UiIcon className="size-4 shrink-0 text-muted-foreground" icon="chevronRight" />
              )}
            </li>
          )
        })}
      </ul>
      <Button onClick={() => navigate('/onboarding')} variant="outline">
        <UiIcon className="mr-1.5 size-4" icon="plus" />
        {t(($) => $.profileWalletAdd)}
      </Button>
    </section>
  )
}

// ─── Address book — withdrawal destinations (CEX & cie) ─────────────────────
const ADDRESS_BOOK_TYPES: readonly FimsAddressBookType[] = [
  'coinbase',
  'nexo',
  'binance',
  'jupiter',
  'fimseur',
  'other',
]

function ProfileAddressBook() {
  const account = useSimpleAccount()
  const { t } = useTranslation('simple')
  const portfolio = useSimplePortfolio(account)
  const member = portfolio.member
  const book = useFimsAddressBook(member?.id, account)
  const createEntry = useFimsAddressBookCreate(account, member?.id ?? 0)
  const deleteEntry = useFimsAddressBookDelete(account, member?.id ?? 0)
  const [adding, setAdding] = useState(false)
  const [label, setLabel] = useState('')
  const [address, setAddress] = useState('')
  const [type, setType] = useState<FimsAddressBookType>('coinbase')

  if (!member) return null

  async function submit() {
    try {
      await createEntry.mutateAsync({ address: address.trim(), label: label.trim(), type })
      setAdding(false)
      setLabel('')
      setAddress('')
      toastSuccess(t(($) => $.profileBookAdded))
    } catch (error) {
      toastError(error)
    }
  }

  return (
    <section className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold text-base">{t(($) => $.profileBookTitle)}</h2>
        {!book.isError && !adding ? (
          <button
            aria-label={t(($) => $.profileBookAdd)}
            className="rounded-full p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            onClick={() => setAdding(true)}
            type="button"
          >
            <UiIcon className="size-5" icon="plus" />
          </button>
        ) : null}
      </div>
      <p className="text-muted-foreground text-xs">{t(($) => $.profileBookHint)}</p>

      {book.isLoading ? (
        <Skeleton className="h-9 w-full" />
      ) : book.isError ? (
        <p className="text-muted-foreground text-sm">{t(($) => $.profileBookUnavailable)}</p>
      ) : (
        <>
          {(book.data ?? []).length === 0 && !adding ? (
            <p className="text-muted-foreground text-sm">{t(($) => $.profileBookEmpty)}</p>
          ) : null}
          <ul className="flex flex-col divide-y">
            {(book.data ?? []).map((entry) => (
              <li className="flex items-center gap-2 py-2" key={entry.id}>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-sm">{entry.label}</span>
                  <span className="block truncate text-muted-foreground text-xs tabular-nums">
                    {typeLabel(entry.type)} · {ellipsify(entry.address, 6)}
                  </span>
                </span>
                <button
                  aria-label={t(($) => $.profileBookDelete)}
                  className="text-muted-foreground transition-colors hover:text-red-500"
                  onClick={() => void deleteEntry.mutateAsync(entry.id).catch(toastError)}
                  type="button"
                >
                  <UiIcon className="size-4" icon="delete" />
                </button>
              </li>
            ))}
          </ul>

          {adding ? (
            <div className="flex flex-col gap-2 rounded-xl border p-3">
              <input
                className="rounded-lg border px-3 py-2 text-sm outline-none"
                onChange={(event) => setLabel(event.target.value)}
                placeholder={t(($) => $.profileBookLabel)}
                type="text"
                value={label}
              />
              <input
                className="rounded-lg border px-3 py-2 text-sm outline-none"
                onChange={(event) => setAddress(event.target.value)}
                placeholder={t(($) => $.profileBookAddress)}
                type="text"
                value={address}
              />
              <Select onValueChange={(value) => setType(value as FimsAddressBookType)} value={type}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ADDRESS_BOOK_TYPES.map((entryType) => (
                    <SelectItem key={entryType} value={entryType}>
                      {typeLabel(entryType)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <div className="flex gap-2">
                <Button
                  className="flex-1"
                  disabled={!label.trim() || !address.trim() || createEntry.isPending}
                  onClick={() => void submit()}
                >
                  {createEntry.isPending ? <UiLoader className="size-4" /> : t(($) => $.profileBookSave)}
                </Button>
                <Button onClick={() => setAdding(false)} variant="outline">
                  {t(($) => $.profileBookCancel)}
                </Button>
              </div>
            </div>
          ) : null}
        </>
      )}
    </section>
  )
}

function typeLabel(type: FimsAddressBookType): string {
  switch (type) {
    case 'coinbase':
      return 'Coinbase'
    case 'nexo':
      return 'Nexo'
    case 'binance':
      return 'Binance'
    case 'jupiter':
      return 'Jupiter'
    case 'fimseur':
      return 'FiMs'
    case 'other':
      return '—'
  }
}

// ─── Settings — currency & language, beginner-sized ─────────────────────────
function ProfileSettings() {
  const { t } = useTranslation('simple')
  const { currency, setCurrency } = useFimsCurrency()
  const [language, setLanguage] = useSetting('language')
  const supportedLanguages = useSupportedLanguages()

  return (
    <section className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4">
      <h2 className="font-semibold text-base">{t(($) => $.profileSettingsTitle)}</h2>

      <div className="flex items-center justify-between gap-3">
        <span className="text-muted-foreground text-sm">{t(($) => $.profileSettingsCurrency)}</span>
        <Select onValueChange={(value) => void setCurrency(value as 'EUR' | 'SOL' | 'USD')} value={currency}>
          <SelectTrigger className="w-28">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="EUR">EUR €</SelectItem>
            <SelectItem value="USD">USD $</SelectItem>
            <SelectItem value="SOL">SOL</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <div className="flex items-center justify-between gap-3">
        <span className="text-muted-foreground text-sm">{t(($) => $.profileSettingsLanguage)}</span>
        <Select
          onValueChange={(value) => {
            void setLanguage(value)
            void i18n.changeLanguage(resolveLanguage(value))
          }}
          value={language ?? LANGUAGE_AUTO}
        >
          <SelectTrigger className="w-28">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={LANGUAGE_AUTO}>Auto</SelectItem>
            {Object.entries(supportedLanguages).map(([code, name]) => (
              <SelectItem key={code} value={code}>
                {name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </section>
  )
}
