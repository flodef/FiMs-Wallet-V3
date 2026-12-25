import type { Address } from '@solana/kit'
import { useNetworkActive } from '@workspace/db-react/use-network-active'
import { ExplorerUiTxExternalLink } from '@workspace/feature-explorer/ui/explorer-ui-tx-external-link'
import { useFimsTokens } from '@workspace/feature-fims/data-access/use-fims'
import { useFimsCurrency } from '@workspace/feature-fims/data-access/use-fims-currency'
import { useFimsEarnDeposit, useFimsEarnPool } from '@workspace/feature-fims/data-access/use-fims-earn'
import { useFimsWrappedDeposit } from '@workspace/feature-fims/data-access/use-fims-wrapped'
import { useFimsSwap, useJupiterQuote } from '@workspace/feature-fims/data-access/use-jupiter'
import { FIMS_KNOWN_MINTS } from '@workspace/feature-fims/fims-constants'
import { earnDepositShares, type FimsEarnProduct } from '@workspace/feature-fims/fims-earn'
import { getFimsPlatformFeeBps } from '@workspace/feature-fims/fims-fee-config'
import { STABLE_MINTS } from '@workspace/feature-fims/fims-portfolio-pricing-provider'
import { formatTokenUnits, parseTokenUnits } from '@workspace/feature-fims/fims-units'
import { useGetTokenBalances } from '@workspace/feature-portfolio/data-access/use-get-token-balances'
import { useTranslation } from '@workspace/i18n'
import { MINT_EURC } from '@workspace/solana-client/constants'
import { useGetTokenMetadataJupiter } from '@workspace/solana-client-react/use-get-token-metadata-jupiter'
import { Button } from '@workspace/ui/components/button'
import { UiDrawer } from '@workspace/ui/components/ui-drawer'
import { UiIcon } from '@workspace/ui/components/ui-icon'
import { UiLoader } from '@workspace/ui/components/ui-loader'
import { toastError } from '@workspace/ui/lib/toast-error'
import { cn } from '@workspace/ui/lib/utils'
import { useMemo, useState } from 'react'
import { useSimpleAccount } from './simple-shell.tsx'
import { SimpleUiTokenIcon } from './simple-ui-token-icon.tsx'

// The selection the parent hands to the sheet: everything needed to run one
// invest flow, resolved per kind — swaps carry the output mint, épargne the
// earn product, custodial shares the wrapped config entry.
export interface SimpleInvestSelection {
  basket?: { composition: string; name: string; slug: string; url: string }
  description: null | string
  kind: 'basket' | 'earn' | 'info' | 'swap' | 'wrapped'
  label: string
  mint: null | string
  priceEur: null | number
  product?: FimsEarnProduct
  symbol: string
  volatility: null | number
  wrapped?: {
    backingMint: string
    backingPerShare: null | number
    custody: string
    decimals: number
    id: string
  }
  yearlyYield: null | number
}

// One guided invest flow inside the drawer: amount → preview → wallet
// signature → confirmation. Beginner-shaped: one big action button, plain
// French status lines, no jargon. The flow reuses the expert mutations
// verbatim — carve, fee and post-conditions are protocol rules, not
// optional UX.
export function SimpleInvestSheet({
  onClose,
  selection,
}: {
  onClose: () => void
  selection: null | SimpleInvestSelection
}) {
  const { t } = useTranslation('simple')
  const account = useSimpleAccount()
  // The drawer stays mounted during its close animation — keep rendering the
  // last non-null selection so the content does not vanish mid-slide.
  const [retained, setRetained] = useState<SimpleInvestSelection | null>(null)
  if (selection && selection !== retained) setRetained(selection)
  const shown = selection ?? retained

  return (
    <UiDrawer label={t(($) => $.investSheetTitle)} onClose={onClose} open={selection !== null}>
      {shown ? (
        <SimpleInvestFlow account={account} key={`${shown.kind}-${shown.symbol}`} onClose={onClose} selection={shown} />
      ) : null}
    </UiDrawer>
  )
}

function SimpleInvestFlow({
  account,
  onClose,
  selection,
}: {
  account: ReturnType<typeof useSimpleAccount>
  onClose: () => void
  selection: SimpleInvestSelection
}) {
  const { t } = useTranslation('simple')
  const network = useNetworkActive()
  const tokens = useFimsTokens()
  const { format, rates } = useFimsCurrency()
  const balances = useGetTokenBalances({ address: account.publicKey, network })

  const [amountText, setAmountText] = useState('')
  const [signature, setSignature] = useState('')

  // The input asset is fixed for épargne (the product's asset) and custodial
  // shares (the backing); swaps accept any stable the wallet holds — the
  // biggest stable balance becomes the default source.
  const fixedInputMint = selection.kind === 'earn' ? selection.product?.assetMint : selection.wrapped?.backingMint
  const stableSources = useMemo(
    () =>
      balances.filter(
        (item) =>
          item.balance > 0n &&
          (fixedInputMint
            ? item.mint === fixedInputMint
            : // Swapping EURC into EURC is a no-op — the target mint itself
              // never appears as a source.
              STABLE_MINTS.has(item.mint) && item.mint !== selection.mint),
      ),
    [balances, fixedInputMint, selection.mint],
  )
  const [pickedMint, setPickedMint] = useState<null | string>(null)
  const inputToken = useMemo(() => {
    if (pickedMint) return stableSources.find((item) => item.mint === pickedMint) ?? null
    return stableSources[0] ?? null
  }, [pickedMint, stableSources])

  const inputDecimals = inputToken?.decimals ?? 6
  const amount = useMemo(() => {
    if (!amountText) return 0n
    try {
      return parseTokenUnits(amountText, inputDecimals)
    } catch {
      return 0n
    }
  }, [amountText, inputDecimals])

  // Input price for the fiat conversions — independent of any balance: the
  // preview matters most before the member owns the source stable. Tontine
  // carve: the invest input is always a par stablecoin, so the realized gain
  // on the outgoing units is structurally zero and there is nothing to carve.
  // (The carve still applies where it is real — selling an appreciated asset
  // goes through the expert flows, which reconstruct the exact cost basis.)
  const inputMint = inputToken?.mint ?? fixedInputMint ?? MINT_EURC
  const inputPriceEur = useMemo(() => {
    const fimsPrice = tokens.data?.find((token) => token.address === inputMint)?.value
    if (fimsPrice) return fimsPrice
    const usd = inputToken?.metadata?.usdPrice
    return usd && usd > 0 && rates.usd > 0 ? usd / rates.usd : null
  }, [inputMint, inputToken, rates.usd, tokens.data])
  const tontineAmount = 0n
  const investAmount = amount - tontineAmount

  // ─── Per-kind previews and mutations ──────────────────────────────────────
  const earnProduct = selection.kind === 'earn' ? selection.product : undefined
  const pool = useFimsEarnPool(earnProduct ?? null)
  const earnDeposit = useFimsEarnDeposit({ account, network })
  const quote = useJupiterQuote({
    account,
    amount: investAmount,
    inputMint: selection.kind === 'swap' ? inputMint : undefined,
    network,
    outputMint: selection.kind === 'swap' ? (selection.mint ?? undefined) : undefined,
    platformFeeBps: getFimsPlatformFeeBps(),
  })
  const swap = useFimsSwap({ account, network })
  const wrappedDeposit = useFimsWrappedDeposit({ account, network })

  // Output decimals: épargne/custodial shares are 6-decimal; swaps take the
  // target mint's decimals from Jupiter metadata.
  const outputMeta = useGetTokenMetadataJupiter(selection.kind === 'swap' && selection.mint ? [selection.mint] : [])
  const outputDecimals = selection.kind === 'swap' ? (outputMeta.data?.[0]?.decimals ?? 9) : 6

  const receiveEstimate = useMemo((): null | { text: string } => {
    if (amount <= 0n) return null
    if (selection.kind === 'earn' && pool.data) {
      const fee = (investAmount * BigInt(getFimsPlatformFeeBps())) / 10_000n
      const shares = earnDepositShares(pool.data, investAmount - fee)
      return { text: `${formatTokenUnits(shares, 6)} ${selection.product?.symbol ?? ''}` }
    }
    if (selection.kind === 'swap' && quote.data) {
      return { text: `${formatTokenUnits(BigInt(quote.data.outAmount), outputDecimals)} ${selection.symbol}` }
    }
    if (selection.kind === 'wrapped' && selection.wrapped?.backingPerShare) {
      const shares = Math.floor(Number(investAmount) / selection.wrapped.backingPerShare)
      return { text: `≈ ${formatTokenUnits(BigInt(shares), 6)} ${selection.symbol}` }
    }
    return null
  }, [amount, investAmount, outputDecimals, pool.data, quote.data, selection])

  // The signature metric from the FiMs dashboard: what THIS deposit earns
  // per day and per month, in fiat — only meaningful for yield products.
  const yieldPreview = useMemo(() => {
    if (amount <= 0n || inputPriceEur == null) return null
    const apy = selection.kind === 'earn' && pool.data ? pool.data.rateBps / 10_000 : null
    if (!apy) return null
    const principal = (Number(amount) / 10 ** inputDecimals) * inputPriceEur
    return { day: (principal * apy) / 365, month: (principal * apy) / 12 }
  }, [amount, inputDecimals, inputPriceEur, pool.data, selection.kind])

  const pending = swap.isPending || earnDeposit.isPending || wrappedDeposit.isPending
  const canSign = account.type !== 'Watched'
  const insufficient = inputToken ? amount > inputToken.balance : false
  const quoting = selection.kind === 'swap' && amount > 0n && quote.isLoading
  const missingQuote = selection.kind === 'swap' && amount > 0n && !quote.data && !quote.isLoading
  const blocked =
    !canSign ||
    amount <= 0n ||
    pending ||
    insufficient ||
    !inputToken ||
    (selection.kind === 'swap' && !quote.data) ||
    (selection.kind === 'earn' && !pool.data) ||
    (selection.kind === 'wrapped' && !selection.wrapped?.backingPerShare)

  const handleInvest = async () => {
    try {
      if (selection.kind === 'earn' && pool.data && selection.product) {
        const sig = await earnDeposit.mutateAsync({ amount: investAmount, pool: pool.data, product: selection.product })
        setSignature(sig)
      } else if (selection.kind === 'swap' && quote.data) {
        const sig = await swap.mutateAsync({
          feeMint: selection.mint as Address,
          quote: quote.data,
          ...(tontineAmount > 0n ? { tontineAmount } : {}),
        })
        setSignature(sig)
      } else if (selection.kind === 'wrapped' && selection.wrapped) {
        const { signature: sig } = await wrappedDeposit.mutateAsync({
          amount: investAmount,
          custody: selection.wrapped.custody,
          direction: 'deposit',
          mint: selection.wrapped.backingMint,
        })
        setSignature(sig)
      }
    } catch (error) {
      toastError(error)
    }
  }

  // Non-investable kinds short-circuit the flow: baskets are minted in
  // Jupiter's own UI (deep-link) and fund shares explain their acquisition
  // path. Both render inside the same drawer shell.
  const isExternal = selection.kind === 'basket' || selection.kind === 'info'

  const inputSymbol = useMemo(() => {
    if (inputToken) {
      return (
        tokens.data?.find((token) => token.address === inputToken.mint)?.symbol ?? inputToken.metadata?.symbol ?? ''
      )
    }
    if (fixedInputMint) {
      return tokens.data?.find((token) => token.address === fixedInputMint)?.symbol ?? backingSymbol(fixedInputMint)
    }
    return 'EURC'
  }, [fixedInputMint, inputToken, tokens.data])

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-3 border-b p-4">
        <SimpleUiTokenIcon className="size-10" mint={selection.mint} symbol={selection.symbol} />
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold">{selection.label}</p>
          <p className="text-muted-foreground text-xs">{selection.symbol}</p>
        </div>
        <button
          aria-label={t(($) => $.assetClose)}
          className="rounded-full p-2 text-muted-foreground hover:bg-muted"
          onClick={onClose}
          type="button"
        >
          <UiIcon className="size-4" icon="x" />
        </button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        {selection.kind === 'basket' && selection.basket ? (
          <div className="space-y-4">
            <p className="text-muted-foreground text-sm">{t(($) => $.investBasketBody)}</p>
            <div className="rounded-xl bg-muted/50 p-3 text-sm">
              <p className="mb-1 font-medium text-muted-foreground text-xs">{t(($) => $.investBasketComposition)}</p>
              <p className="font-medium">{selection.basket.composition}</p>
            </div>
            <Button
              className="w-full"
              onClick={() => window.open(selection.basket?.url, '_blank', 'noopener,noreferrer')}
            >
              <UiIcon className="mr-2 inline size-4" icon="externalLink" />
              {t(($) => $.investBasketAction)}
            </Button>
          </div>
        ) : selection.kind === 'info' ? (
          <div className="space-y-4">
            {selection.description ? <p className="text-muted-foreground text-sm">{selection.description}</p> : null}
            <p className="text-muted-foreground text-sm">{t(($) => $.investFlipBody)}</p>
          </div>
        ) : null}

        {!isExternal && selection.description ? (
          <p className="text-muted-foreground text-sm">{selection.description}</p>
        ) : null}

        {isExternal ? null : signature ? (
          <div className="space-y-4 py-6 text-center">
            <UiIcon className="mx-auto size-12 text-green-500" icon="checkCircle" />
            <p className="font-semibold text-lg">{t(($) => $.investSuccess)}</p>
            <p className="text-muted-foreground text-sm">
              <ExplorerUiTxExternalLink signature={signature} />
            </p>
            <Button className="w-full" onClick={onClose}>
              {t(($) => $.investDone)}
            </Button>
          </div>
        ) : (
          <>
            {/* Amount */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-sm">
                <span className="text-muted-foreground">{t(($) => $.investAmount)}</span>
                {inputToken ? (
                  <span className="text-muted-foreground text-xs">
                    {t(($) => $.investAvailable, {
                      amount: formatTokenUnits(inputToken.balance, inputToken.decimals),
                      symbol: inputSymbol,
                    })}
                  </span>
                ) : null}
              </div>
              <div className="flex items-center gap-2 rounded-xl border p-3">
                <input
                  className="w-full bg-transparent font-semibold text-2xl outline-none placeholder:text-muted-foreground/40"
                  inputMode="decimal"
                  onChange={(event) => setAmountText(event.target.value.replace(/[^0-9.,]/g, ''))}
                  placeholder="0"
                  type="text"
                  value={amountText}
                />
                <span className="shrink-0 font-medium text-muted-foreground">{inputSymbol || '—'}</span>
                {inputToken ? (
                  <button
                    className="shrink-0 rounded-full bg-muted px-2 py-1 font-medium text-xs"
                    onClick={() => setAmountText(formatTokenUnits(inputToken.balance, inputToken.decimals))}
                    type="button"
                  >
                    Max
                  </button>
                ) : null}
              </div>

              {/* Source picker — only when several stables can fund the flow */}
              {stableSources.length > 1 ? (
                <div className="flex flex-wrap gap-1.5">
                  {stableSources.map((item) => {
                    const symbol =
                      tokens.data?.find((token) => token.address === item.mint)?.symbol ?? item.metadata?.symbol ?? '?'
                    return (
                      <button
                        className={cn(
                          'rounded-full border px-2.5 py-1 text-xs',
                          item.mint === inputToken?.mint
                            ? 'border-primary bg-primary/10 font-medium'
                            : 'text-muted-foreground',
                        )}
                        key={item.mint}
                        onClick={() => setPickedMint(item.mint)}
                        type="button"
                      >
                        {symbol}
                      </button>
                    )
                  })}
                </div>
              ) : null}

              {!inputToken ? (
                <p className="rounded-lg bg-amber-500/10 p-3 text-amber-600 text-sm dark:text-amber-400">
                  {selection.kind === 'swap'
                    ? t(($) => $.investNoStable)
                    : t(($) => $.investNoSource, {
                        symbol:
                          selection.kind === 'earn'
                            ? (selection.product?.assetSymbol ?? '')
                            : selection.wrapped
                              ? backingSymbol(selection.wrapped.backingMint)
                              : '',
                      })}
                </p>
              ) : null}
              {insufficient ? <p className="text-red-500 text-sm">{t(($) => $.investInsufficient)}</p> : null}
            </div>

            {/* Preview */}
            {amount > 0n ? (
              <div className="space-y-2 rounded-xl bg-muted/50 p-3 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">{t(($) => $.investReceive)}</span>
                  <span className="font-semibold">
                    {quoting ? <UiLoader className="inline size-4" /> : (receiveEstimate?.text ?? '—')}
                  </span>
                </div>
                {yieldPreview ? (
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">{t(($) => $.investYield)}</span>
                    <span className="font-medium text-green-600 dark:text-green-400">
                      {t(($) => $.investYieldValue, {
                        day: format(yieldPreview.day),
                        month: format(yieldPreview.month),
                      })}
                    </span>
                  </div>
                ) : null}
                {tontineAmount > 0n ? (
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-muted-foreground">{t(($) => $.investCarve)}</span>
                    <span>
                      {formatTokenUnits(tontineAmount, inputDecimals)} {inputSymbol}
                    </span>
                  </div>
                ) : null}
                <div className="flex items-center justify-between text-xs">
                  <span className="text-muted-foreground">{t(($) => $.investFee)}</span>
                  <span>{(getFimsPlatformFeeBps() / 100).toFixed(1)}%</span>
                </div>
              </div>
            ) : null}
            {missingQuote ? <p className="text-red-500 text-sm">{t(($) => $.investNoQuote)}</p> : null}
          </>
        )}
      </div>

      {!signature && !isExternal ? (
        <div className="border-t p-4">
          <Button className="w-full" disabled={blocked} onClick={() => void handleInvest()}>
            {pending ? (
              <>
                <UiLoader className="mr-2 inline size-4" />
                {t(($) => $.investPending)}
              </>
            ) : (
              t(($) => $.investAction)
            )}
          </Button>
          {pending ? (
            <p className="mt-2 text-center text-muted-foreground text-xs">{t(($) => $.investPendingHint)}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

// The backing stable's display symbol — the wrapped config only carries the
// mint, and the invest copy wants "EURC"/"USDG", not an address.
function backingSymbol(backingMint: string): string {
  for (const [symbol, mint] of Object.entries(FIMS_KNOWN_MINTS)) {
    if (mint === backingMint) return symbol
  }
  return 'EURC'
}
