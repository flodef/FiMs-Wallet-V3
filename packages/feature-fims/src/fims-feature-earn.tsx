import type { Account } from '@workspace/db/account/account'
import { useNetworkActive } from '@workspace/db-react/use-network-active'
import { ExplorerUiTxExternalLink } from '@workspace/feature-explorer/ui/explorer-ui-tx-external-link'
import { useGetTokenBalances } from '@workspace/feature-portfolio/data-access/use-get-token-balances'
import { useTranslation } from '@workspace/i18n'
import { Button } from '@workspace/ui/components/button'
import { UiCard } from '@workspace/ui/components/ui-card'
import { UiLoader } from '@workspace/ui/components/ui-loader'
import { toastError } from '@workspace/ui/lib/toast-error'
import { useMemo, useState } from 'react'
import { useFimsMember, useFimsTokens } from './data-access/use-fims.tsx'
import { useFimsCurrency } from './data-access/use-fims-currency.tsx'
import { useFimsEarnDeposit, useFimsEarnPool, useFimsEarnWithdraw } from './data-access/use-fims-earn.tsx'
import { useFimsRealized } from './data-access/use-fims-realized.tsx'
import {
  isQueuedRedeemError,
  useFimsWrappedConfig,
  useFimsWrappedDeposit,
  useFimsWrappedRedeem,
} from './data-access/use-fims-wrapped.tsx'
import { earnDepositShares, earnWithdrawAssets, FIMS_EARN_PRODUCTS, type FimsEarnProduct } from './fims-earn.ts'
import { getFimsPlatformFeeBps, getFimsTontineRate } from './fims-fee-config.ts'
import { computeFimsSendSplit, fimsBasisKey } from './fims-realized.ts'
import { formatTokenUnits, parseTokenUnits } from './fims-units.ts'

// Épargne: yield savings on stablecoins, held directly by the member. The
// yield token appreciates against its asset — that appreciation is the
// member's gain, carved at exit like every other realized gain.
export function FimsFeatureEarn({ account }: { account: Account }) {
  const { t } = useTranslation('fims')
  return (
    <div className="space-y-4">
      <p className="text-muted-foreground text-sm">{t(($) => $.earnIntro)}</p>
      <FimsFusdCard account={account} />
      {FIMS_EARN_PRODUCTS.map((product) => (
        <FimsEarnCard account={account} key={product.mint} product={product} />
      ))}
    </div>
  )
}

// FUSD — the custodial FiMs share token. The member deposits USDG to the
// custody wallet; the server verifies the transfer and settles the
// conversion custodially at the exact backing-per-share rate. The backing
// sits in the custody wallet's Kamino position, so the share appreciates
// against USDG with the position's yield. No client-side carve or fee:
// both are enforced in custody at settlement — exits carve 10% of the
// realized gain automatically.
function FimsFusdCard({ account }: { account: Account }) {
  const { t } = useTranslation('fims')
  const network = useNetworkActive()
  const balances = useGetTokenBalances({ address: account.publicKey, network })
  const { format } = useFimsCurrency()
  const config = useFimsWrappedConfig()
  const deposit = useFimsWrappedDeposit({ account, network })
  const redeem = useFimsWrappedRedeem({ account, network })
  const { member } = useFimsMember(account.publicKey, account)
  const { basis } = useFimsRealized(member, account, network)
  const tokens = useFimsTokens()

  const [mode, setMode] = useState<'deposit' | 'withdraw'>('deposit')
  const [amountText, setAmountText] = useState('')
  const [signature, setSignature] = useState('')
  const [settled, setSettled] = useState<'processing' | 'queued' | null>(null)

  const product = useMemo(() => config.data?.products.find((p) => p.id === 'fims-usd') ?? null, [config.data])
  const custody = config.data?.custody ?? null

  const shareBalance = useMemo(
    () => (product ? balances.find((b) => b.mint === product.mint) : undefined),
    [balances, product],
  )
  const assetBalance = useMemo(
    () => (product ? balances.find((b) => b.mint === product.backingMint) : undefined),
    [balances, product],
  )

  const decimals = 6
  const amount = useMemo(() => {
    if (!amountText) return 0n
    try {
      return parseTokenUnits(amountText, decimals)
    } catch {
      return 0n
    }
  }, [amountText])

  const rate = product?.backingPerShare ?? null
  const inputBalance = mode === 'deposit' ? assetBalance : shareBalance

  // Receive estimates at the live backing-per-share rate, conversion fee
  // inside — display-only: the server reprices exactly at settlement. The
  // withdraw estimate deducts the same carve the server will enforce: the
  // cost basis aggregation is the exact same one (member ledger), so the
  // estimate is exact whenever the chain backfill is complete.
  const feeRate = getFimsPlatformFeeBps() / 10_000
  const avgBuyEur = member && product ? (basis.get(fimsBasisKey(product.mint)) ?? null) : null
  // The carve gain share is computed in EUR — same currency as the ledger
  // basis — using the tokens table rows the sync maintains: FUSD's own EUR
  // value when present, else rate × the USDG row's EUR price.
  const fusdPriceEur = useMemo(() => {
    if (!rate) return null
    const rows = tokens.data ?? []
    const fusdRow = rows.find((r) => r.symbol === 'FUSD')
    if (fusdRow?.value && fusdRow.value > 0) return fusdRow.value
    const usdgRow = rows.find((r) => r.symbol === 'USDG')
    if (usdgRow?.value && usdgRow.value > 0) return rate * usdgRow.value
    return null
  }, [rate, tokens.data])
  const receiveEstimate = useMemo(() => {
    if (!rate || amount <= 0n) return null
    if (mode === 'deposit') {
      const units = (amount * BigInt(Math.round((1 - feeRate) * 1e9))) / BigInt(Math.round(rate * 1e9))
      return { symbol: product?.symbol ?? 'FUSD', units }
    }
    // Carve in product units first — the backing pays on the remainder.
    const priceEur = fusdPriceEur ?? 0
    const gainShare = priceEur > 0 ? Math.max(0, (priceEur - (avgBuyEur ?? 0)) / priceEur) : 0
    const carveScaled = BigInt(Math.floor(getFimsTontineRate() * gainShare * 1e9))
    const carveUnits = (amount * carveScaled) / 1_000_000_000n
    const netUnits = amount - carveUnits
    const scaled = BigInt(Math.round(rate * 1e9)) * BigInt(Math.round((1 - feeRate) * 1e9))
    return { symbol: 'USDG', units: (netUnits * scaled) / 1_000_000_000_000_000_000n }
  }, [amount, avgBuyEur, feeRate, fusdPriceEur, mode, product?.symbol, rate])

  const positionEur = useMemo(() => {
    if (!shareBalance || !rate) return null
    // USDG is a USD stable — the EUR display uses the currency formatter's
    // own conversion, consistent with the rest of the wallet.
    return (Number(shareBalance.balance) / 1e6) * rate
  }, [rate, shareBalance])

  if (!product || !custody) return null

  const canSign = account.type !== 'Watched'
  const pending = deposit.isPending || redeem.isPending
  const blocked = !canSign || amount <= 0n || pending || !rate

  const handleAction = async () => {
    try {
      const mint = mode === 'deposit' ? product.backingMint : product.mint
      const mutation = mode === 'deposit' ? deposit : redeem
      const { signature: sig } = await mutation.mutateAsync({
        amount,
        custody,
        direction: mode === 'deposit' ? 'deposit' : 'redeem',
        mint,
      })
      setSignature(sig)
      setSettled('processing')
      setAmountText('')
    } catch (error) {
      // A liquidity-queued redeem is a terminal answer, not a failure —
      // surface it as state, everything else as a toast.
      if (isQueuedRedeemError(error)) {
        setSettled('queued')
      } else {
        toastError(error)
      }
    }
  }

  return (
    <UiCard
      title={
        <span className="flex items-center justify-between gap-2">
          <span>{product.symbol} — USDG</span>
          {rate ? (
            <span className="rounded-full bg-green-500/10 px-2 py-0.5 font-semibold text-green-600 text-xs dark:text-green-400">
              1 {product.symbol} = {rate.toFixed(4)} USDG
            </span>
          ) : null}
        </span>
      }
    >
      <div className="space-y-4">
        {shareBalance && shareBalance.balance > 0n ? (
          <div className="rounded-md border bg-muted/40 p-3 text-sm">
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">{t(($) => $.earnPosition)}</span>
              <span className="font-semibold">
                {formatTokenUnits(shareBalance.balance, decimals)} {product.symbol}
                {rate
                  ? ` ≈ ${formatTokenUnits((shareBalance.balance * BigInt(Math.round(rate * 1e9))) / 1_000_000_000n, decimals)} USDG`
                  : ''}
              </span>
            </div>
            {positionEur != null ? (
              <div className="mt-1 text-right text-muted-foreground text-xs">≈ {format(positionEur)}</div>
            ) : null}
          </div>
        ) : null}

        <div className="flex rounded-full border p-0.5 text-sm">
          {(['deposit', 'withdraw'] as const).map((m) => (
            <button
              className={`flex-1 rounded-full px-3 py-1 font-medium ${mode === m ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'}`}
              key={m}
              onClick={() => {
                setMode(m)
                setAmountText('')
                setSignature('')
                setSettled(null)
              }}
              type="button"
            >
              {m === 'deposit' ? t(($) => $.earnDeposit) : t(($) => $.earnWithdraw)}
            </button>
          ))}
        </div>

        <div className="space-y-1 rounded-xl border bg-muted/40 p-3">
          <div className="flex items-center justify-between text-muted-foreground text-xs">
            <span>
              {mode === 'deposit'
                ? t(($) => $.earnDepositLabel, { asset: 'USDG' })
                : t(($) => $.earnWithdrawLabel, { symbol: product.symbol })}
            </span>
            <span>
              {t(($) => $.tokenBalance)}: {inputBalance ? formatTokenUnits(inputBalance.balance, decimals) : '0'}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <input
              aria-label={mode === 'deposit' ? t(($) => $.earnDeposit) : t(($) => $.earnWithdraw)}
              className="min-w-0 flex-1 bg-transparent font-semibold text-2xl outline-none placeholder:text-muted-foreground/50"
              inputMode="decimal"
              onChange={(e) => {
                setAmountText(e.target.value)
                setSignature('')
                setSettled(null)
              }}
              placeholder="0.0"
              value={amountText}
            />
            <span className="shrink-0 rounded-full bg-background px-3 py-1 font-semibold text-sm">
              {mode === 'deposit' ? 'USDG' : product.symbol}
            </span>
          </div>
          <div className="flex min-h-6 items-center justify-end text-muted-foreground text-xs">
            <span className="flex gap-1">
              {inputBalance ? (
                <>
                  <button
                    className="rounded-full bg-background px-2 py-0.5 font-semibold text-[10px] uppercase hover:bg-muted"
                    onClick={() => setAmountText(formatTokenUnits(inputBalance.balance / 2n, decimals))}
                    type="button"
                  >
                    50%
                  </button>
                  <button
                    className="rounded-full bg-background px-2 py-0.5 font-semibold text-[10px] uppercase hover:bg-muted"
                    onClick={() => setAmountText(formatTokenUnits(inputBalance.balance, decimals))}
                    type="button"
                  >
                    {t(($) => $.swapMax)}
                  </button>
                </>
              ) : null}
            </span>
          </div>
        </div>

        {amount > 0n ? (
          <div className="space-y-1 text-muted-foreground text-sm">
            {receiveEstimate ? (
              <div>
                {t(($) => $.earnReceiveEstimate)} ≈ {formatTokenUnits(receiveEstimate.units, decimals)}{' '}
                {receiveEstimate.symbol}
              </div>
            ) : null}
            <div>
              {t(($) => $.swapPlatformFee)}: {feeRate.toFixed(2)}%
            </div>
            <div className="text-xs">{t(($) => $.earnFusdCarveNote)}</div>
          </div>
        ) : null}

        {signature ? (
          <div className="space-y-1 text-sm">
            <p>{settled === 'queued' ? t(($) => $.earnFusdQueued) : t(($) => $.earnFusdProcessing)}</p>
            <p>
              {t(($) => $.swapSuccess)}{' '}
              <ExplorerUiTxExternalLink className="text-primary underline" signature={signature}>
                {t(($) => $.swapViewTx)}
              </ExplorerUiTxExternalLink>
            </p>
          </div>
        ) : null}

        <div className="flex justify-end">
          <Button disabled={blocked} onClick={handleAction}>
            {pending ? <UiLoader className="size-4" /> : null}
            {mode === 'deposit' ? t(($) => $.earnDeposit) : t(($) => $.earnWithdraw)}
          </Button>
        </div>
        {!canSign ? <p className="text-muted-foreground text-xs">{t(($) => $.swapWatchOnly)}</p> : null}
        {mode === 'deposit' && !assetBalance ? (
          <p className="text-muted-foreground text-xs">{t(($) => $.earnNoAssetHint, { asset: 'USDG' })}</p>
        ) : null}
      </div>
    </UiCard>
  )
}

function FimsEarnCard({ account, product }: { account: Account; product: FimsEarnProduct }) {
  const { t } = useTranslation('fims')
  const network = useNetworkActive()
  const balances = useGetTokenBalances({ address: account.publicKey, network })
  const { format } = useFimsCurrency()
  const { member } = useFimsMember(account.publicKey, account)
  const { basis, isLoading: basisLoading } = useFimsRealized(member, account, network)
  const pool = useFimsEarnPool(product)
  const deposit = useFimsEarnDeposit({ account, network })
  const withdraw = useFimsEarnWithdraw({ account, network })

  const [mode, setMode] = useState<'deposit' | 'withdraw'>('deposit')
  const [amountText, setAmountText] = useState('')
  const [signature, setSignature] = useState('')

  const assetBalance = useMemo(() => balances.find((b) => b.mint === product.assetMint), [balances, product.assetMint])
  const shareBalance = useMemo(() => balances.find((b) => b.mint === product.mint), [balances, product.mint])

  const inputBalance = mode === 'deposit' ? assetBalance : shareBalance
  const inputDecimals = product.decimals
  const amount = useMemo(() => {
    if (!amountText) return 0n
    try {
      return parseTokenUnits(amountText, inputDecimals)
    } catch {
      return 0n
    }
  }, [amountText, inputDecimals])

  // The share token's EUR price IS the pool exchange rate: one share redeems
  // convertToAssets/1e6 asset units, and the asset is a par stable (1 EUR
  // for EURC). No external price feed needed — this is the exact rate.
  const sharePriceEur = pool.data ? Number(pool.data.convertToAssets) / 1e6 : null

  // Withdrawal split: carve on the realized gain first, operating fee on the
  // remainder — same convention as sends and swaps.
  const avgBuyEur = member ? (basis.get(fimsBasisKey(product.mint)) ?? null) : null
  const split = useMemo(() => {
    if (mode !== 'withdraw' || amount <= 0n) return null
    return computeFimsSendSplit({
      amount,
      avgBuyEur,
      feeRate: member ? getFimsPlatformFeeBps() / 10_000 : 0,
      priceEur: sharePriceEur,
      tontineRate: member ? getFimsTontineRate() : 0,
    })
  }, [amount, avgBuyEur, member, mode, sharePriceEur])

  // Receive estimates at the pool rate — the same math the guard floors.
  const receiveEstimate = useMemo(() => {
    if (!pool.data || amount <= 0n) return null
    if (mode === 'deposit') {
      const fee = (amount * BigInt(getFimsPlatformFeeBps())) / 10_000n
      return { symbol: product.symbol, units: earnDepositShares(pool.data, amount - fee) }
    }
    if (!split) return null
    return { symbol: product.assetSymbol, units: earnWithdrawAssets(pool.data, split.destination) }
  }, [amount, mode, pool.data, product, split])

  const positionEur = useMemo(() => {
    if (!shareBalance || !pool.data) return null
    // The asset is a par stable (1 EURC = 1 EUR), so the asset-equivalent
    // of the shares IS the EUR value — the exact redemption-rate value.
    return Number(earnWithdrawAssets(pool.data, shareBalance.balance)) / 1e6
  }, [pool.data, shareBalance])

  const canSign = account.type !== 'Watched'
  const pending = deposit.isPending || withdraw.isPending
  const blocked = !canSign || !pool.data || amount <= 0n || pending || (member != null && basisLoading)

  const handleAction = async () => {
    if (!pool.data) return
    try {
      const sig =
        mode === 'deposit'
          ? await deposit.mutateAsync({ amount, pool: pool.data, product })
          : split
            ? await withdraw.mutateAsync({
                amount,
                carveAmount: split.tontine,
                feeAmount: split.fee,
                pool: pool.data,
                product,
              })
            : undefined
      if (sig) {
        setSignature(sig)
        setAmountText('')
      }
    } catch (error) {
      toastError(error)
    }
  }

  return (
    <UiCard
      title={
        <span className="flex items-center justify-between gap-2">
          <span>
            {t(($) => $.earnCardTitle, { asset: product.assetSymbol })} — {product.symbol}
          </span>
          {pool.data ? (
            <span className="rounded-full bg-green-500/10 px-2 py-0.5 font-semibold text-green-600 text-xs dark:text-green-400">
              {(pool.data.rateBps / 100).toFixed(1)}% APY
            </span>
          ) : null}
        </span>
      }
    >
      <div className="space-y-4">
        {shareBalance && shareBalance.balance > 0n && positionEur != null ? (
          <div className="rounded-md border bg-muted/40 p-3 text-sm">
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">{t(($) => $.earnPosition)}</span>
              <span className="font-semibold">
                {formatTokenUnits(shareBalance.balance, inputDecimals)} {product.symbol}
                {pool.data
                  ? ` ≈ ${formatTokenUnits(earnWithdrawAssets(pool.data, shareBalance.balance), inputDecimals)} ${product.assetSymbol}`
                  : ''}
              </span>
            </div>
            <div className="mt-1 text-right text-muted-foreground text-xs">≈ {format(positionEur)}</div>
          </div>
        ) : null}

        <div className="flex rounded-full border p-0.5 text-sm">
          {(['deposit', 'withdraw'] as const).map((m) => (
            <button
              className={`flex-1 rounded-full px-3 py-1 font-medium ${mode === m ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'}`}
              key={m}
              onClick={() => {
                setMode(m)
                setAmountText('')
                setSignature('')
              }}
              type="button"
            >
              {m === 'deposit' ? t(($) => $.earnDeposit) : t(($) => $.earnWithdraw)}
            </button>
          ))}
        </div>

        <div className="space-y-1 rounded-xl border bg-muted/40 p-3">
          <div className="flex items-center justify-between text-muted-foreground text-xs">
            <span>
              {mode === 'deposit'
                ? t(($) => $.earnDepositLabel, { asset: product.assetSymbol })
                : t(($) => $.earnWithdrawLabel, { symbol: product.symbol })}
            </span>
            <span>
              {t(($) => $.tokenBalance)}: {inputBalance ? formatTokenUnits(inputBalance.balance, inputDecimals) : '0'}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <input
              aria-label={mode === 'deposit' ? t(($) => $.earnDeposit) : t(($) => $.earnWithdraw)}
              className="min-w-0 flex-1 bg-transparent font-semibold text-2xl outline-none placeholder:text-muted-foreground/50"
              inputMode="decimal"
              onChange={(e) => {
                setAmountText(e.target.value)
                setSignature('')
              }}
              placeholder="0.0"
              value={amountText}
            />
            <span className="shrink-0 rounded-full bg-background px-3 py-1 font-semibold text-sm">
              {mode === 'deposit' ? product.assetSymbol : product.symbol}
            </span>
          </div>
          <div className="flex min-h-6 items-center justify-end text-muted-foreground text-xs">
            <span className="flex gap-1">
              {inputBalance ? (
                <>
                  <button
                    className="rounded-full bg-background px-2 py-0.5 font-semibold text-[10px] uppercase hover:bg-muted"
                    onClick={() => setAmountText(formatTokenUnits(inputBalance.balance / 2n, inputDecimals))}
                    type="button"
                  >
                    50%
                  </button>
                  <button
                    className="rounded-full bg-background px-2 py-0.5 font-semibold text-[10px] uppercase hover:bg-muted"
                    onClick={() => setAmountText(formatTokenUnits(inputBalance.balance, inputDecimals))}
                    type="button"
                  >
                    {t(($) => $.swapMax)}
                  </button>
                </>
              ) : null}
            </span>
          </div>
        </div>

        {pool.data && amount > 0n ? (
          <div className="space-y-1 text-muted-foreground text-sm">
            {receiveEstimate ? (
              <div>
                {t(($) => $.earnReceiveEstimate)} ≈ {formatTokenUnits(receiveEstimate.units, inputDecimals)}{' '}
                {receiveEstimate.symbol}
              </div>
            ) : null}
            <div>
              {t(($) => $.swapPlatformFee)}: {(getFimsPlatformFeeBps() / 100).toFixed(2)}%
            </div>
            {mode === 'withdraw' && split ? (
              <div>
                {t(($) => $.swapTontineFee)}:{' '}
                {split.tontine > 0n
                  ? `${formatTokenUnits(split.tontine, inputDecimals)} ${product.symbol}`
                  : t(($) => $.swapTontineFeeValue, { rate: getFimsTontineRate() * 100 })}
              </div>
            ) : null}
          </div>
        ) : null}

        {pool.isError ? <p className="text-destructive text-sm">{t(($) => $.earnPoolError)}</p> : null}
        {pool.isLoading ? <UiLoader className="size-5" /> : null}
        {member && basisLoading ? (
          <p className="text-muted-foreground text-sm">
            <UiLoader className="mr-1 inline size-4" />
            {t(($) => $.gainCheckPending)}
          </p>
        ) : null}

        {signature ? (
          <p className="text-sm">
            {t(($) => $.swapSuccess)}{' '}
            <ExplorerUiTxExternalLink className="text-primary underline" signature={signature}>
              {t(($) => $.swapViewTx)}
            </ExplorerUiTxExternalLink>
          </p>
        ) : null}

        <div className="flex justify-end">
          <Button disabled={blocked} onClick={handleAction}>
            {pending ? <UiLoader className="size-4" /> : null}
            {mode === 'deposit' ? t(($) => $.earnDeposit) : t(($) => $.earnWithdraw)}
          </Button>
        </div>
        {!canSign ? <p className="text-muted-foreground text-xs">{t(($) => $.swapWatchOnly)}</p> : null}
        {mode === 'deposit' && !assetBalance ? (
          <p className="text-muted-foreground text-xs">{t(($) => $.earnNoAssetHint, { asset: product.assetSymbol })}</p>
        ) : null}
      </div>
    </UiCard>
  )
}
