import type { Account } from '@workspace/db/account/account'
import { useNetworkActive } from '@workspace/db-react/use-network-active'
import { ExplorerUiTxExternalLink } from '@workspace/feature-explorer/ui/explorer-ui-tx-external-link'
import { useGetTokenBalances } from '@workspace/feature-portfolio/data-access/use-get-token-balances'
import { useTranslation } from '@workspace/i18n'
import { formatNumber } from '@workspace/i18n/format'
import { Button } from '@workspace/ui/components/button'
import { UiCard } from '@workspace/ui/components/ui-card'
import { UiLoader } from '@workspace/ui/components/ui-loader'
import { toastError } from '@workspace/ui/lib/toast-error'
import { useMemo, useState } from 'react'
import { useFimsMember, useFimsTokens } from './data-access/use-fims.tsx'
import { useFimsCurrency } from './data-access/use-fims-currency.tsx'
import {
  FIMS_LEVERAGED_PRODUCTS,
  type FimsLeveragedProductInfo,
  useFimsLeveragedRedeem,
} from './data-access/use-fims-leveraged.tsx'
import { useFimsRealized } from './data-access/use-fims-realized.tsx'
import { isQueuedRedeemError, useFimsWrappedConfig } from './data-access/use-fims-wrapped.tsx'
import { getFimsTontineRate } from './fims-fee-config.ts'
import { fimsBasisKey } from './fims-realized.ts'
import { formatTokenUnits, parseTokenUnits } from './fims-units.ts'

// Leveraged positions redeem — the member sends FSOL/FLiP back to custody
// and receives the collateral (JLP/JupSOL) 1:1 in units of underlying, minus
// the tontine carve on the realized gain. The carve is enforced in custody
// at settlement; the client only estimates it for display. No conversion
// fee, no price oracle in the conversion — the tokens ARE the collateral
// claim.
export function FimsUiLeveragedRedeem({ account }: { account: Account }) {
  const { t } = useTranslation('fims')
  const network = useNetworkActive()
  const balances = useGetTokenBalances({ address: account.publicKey, network })
  const config = useFimsWrappedConfig()
  const custody = config.data?.custody ?? null

  const held = useMemo(
    () =>
      FIMS_LEVERAGED_PRODUCTS.map((product) => ({
        balance: balances.find((b) => b.mint === product.mint),
        product,
      })).filter((entry) => entry.balance && entry.balance.balance > 0n),
    [balances],
  )

  if (!held.length) return null

  return (
    <UiCard title={t(($) => $.leveragedTitle)}>
      <div className="space-y-4">
        <p className="text-muted-foreground text-sm">{t(($) => $.leveragedIntro)}</p>
        {held.map(({ balance, product }) => (
          <FimsLeveragedRedeemRow
            account={account}
            balance={balance?.balance ?? 0n}
            custody={custody}
            key={product.mint}
            product={product}
          />
        ))}
      </div>
    </UiCard>
  )
}

function FimsLeveragedRedeemRow({
  account,
  balance,
  custody,
  product,
}: {
  account: Account
  balance: bigint
  custody: null | string
  product: FimsLeveragedProductInfo
}) {
  const { t } = useTranslation('fims')
  const network = useNetworkActive()
  const { format } = useFimsCurrency()
  const redeem = useFimsLeveragedRedeem({ account, network })
  const { member } = useFimsMember(account.publicKey, account)
  const { basis } = useFimsRealized(member, account, network)
  const tokens = useFimsTokens()

  const [amountText, setAmountText] = useState('')
  const [signature, setSignature] = useState('')
  const [settled, setSettled] = useState<'done' | 'processing' | 'queued' | null>(null)

  const decimals = product.wrappedDecimals
  const amount = useMemo(() => {
    if (!amountText) return 0n
    try {
      return parseTokenUnits(amountText, decimals)
    } catch {
      return 0n
    }
  }, [amountText, decimals])

  // The carve gain share uses the tokens-table EUR price — the same feed the
  // server carves with — and the exact ledger cost basis.
  const priceEur = useMemo(() => {
    const row = (tokens.data ?? []).find((r) => r.symbol === product.symbol)
    return row?.value && row.value > 0 ? row.value : null
  }, [product.symbol, tokens.data])
  const avgBuyEur = member ? (basis.get(fimsBasisKey(product.mint)) ?? null) : null

  // Settlement split estimate — mirrors redeemSplit server-side: carve in
  // product units first, collateral 1:1 (decimal-shifted) on the remainder.
  const estimate = useMemo(() => {
    if (amount <= 0n) return null
    const gainShare = priceEur ? Math.max(0, (priceEur - (avgBuyEur ?? 0)) / priceEur) : 0
    const carveScaled = BigInt(Math.floor(getFimsTontineRate() * gainShare * 1e9))
    const carveUnits = (amount * carveScaled) / 1_000_000_000n
    const burnUnits = amount - carveUnits
    const shift = product.wrappedDecimals - product.collateralDecimals
    const collateralUnits = shift >= 0 ? burnUnits / 10n ** BigInt(shift) : burnUnits * 10n ** BigInt(-shift)
    return { carveUnits, collateralUnits }
  }, [amount, avgBuyEur, priceEur, product])

  const positionEur = priceEur != null ? (Number(balance) / 10 ** decimals) * priceEur : null

  const canSign = account.type !== 'Watched'
  const blocked = !canSign || !custody || amount <= 0n || amount > balance || redeem.isPending

  const handleRedeem = async () => {
    if (!custody) return
    try {
      const { signature: sig } = await redeem.mutateAsync({ amount, custody, mint: product.mint })
      setSignature(sig)
      setSettled('processing')
      setAmountText('')
    } catch (error) {
      // A liquidity-queued redeem is a terminal answer, not a failure — the
      // transfer landed and the claim is registered; the keeper settles it.
      if (isQueuedRedeemError(error)) {
        setSettled('queued')
      } else {
        toastError(error)
      }
    }
  }

  return (
    <div className="space-y-3 rounded-xl border p-3">
      <div className="flex items-center justify-between text-sm">
        <span className="font-semibold">{product.symbol}</span>
        <span className="text-muted-foreground">
          {formatNumber(Number(balance) / 10 ** decimals, { maximumFractionDigits: 4 })} {product.symbol}
          {positionEur != null ? ` ≈ ${format(positionEur)}` : ''}
        </span>
      </div>

      <div className="space-y-1 rounded-xl border bg-muted/40 p-3">
        <div className="flex items-center justify-between text-muted-foreground text-xs">
          <span>{t(($) => $.leveragedRedeemLabel, { symbol: product.symbol })}</span>
          <span className="flex gap-1">
            <button
              className="rounded-full bg-background px-2 py-0.5 font-semibold text-[10px] uppercase hover:bg-muted"
              onClick={() => setAmountText(formatTokenUnits(balance / 2n, decimals))}
              type="button"
            >
              50%
            </button>
            <button
              className="rounded-full bg-background px-2 py-0.5 font-semibold text-[10px] uppercase hover:bg-muted"
              onClick={() => setAmountText(formatTokenUnits(balance, decimals))}
              type="button"
            >
              {t(($) => $.swapMax)}
            </button>
          </span>
        </div>
        <div className="flex items-center gap-2">
          <input
            aria-label={t(($) => $.leveragedRedeem)}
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
          <span className="shrink-0 rounded-full bg-background px-3 py-1 font-semibold text-sm">{product.symbol}</span>
        </div>
      </div>

      {amount > 0n && estimate ? (
        <div className="space-y-1 text-muted-foreground text-sm">
          <div>
            {t(($) => $.earnReceiveEstimate)} ≈ {formatTokenUnits(estimate.collateralUnits, product.collateralDecimals)}{' '}
            {product.collateralSymbol}
          </div>
          {estimate.carveUnits > 0n ? (
            <div className="text-xs">
              {t(($) => $.leveragedCarveLine, {
                carve: formatTokenUnits(estimate.carveUnits, decimals),
                symbol: product.symbol,
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {signature || settled === 'queued' ? (
        <div className="space-y-1 text-sm">
          <p>{settled === 'queued' ? t(($) => $.leveragedQueued) : t(($) => $.leveragedProcessing)}</p>
          {signature ? (
            <p>
              {t(($) => $.swapSuccess)}{' '}
              <ExplorerUiTxExternalLink className="text-primary underline" signature={signature}>
                {t(($) => $.swapViewTx)}
              </ExplorerUiTxExternalLink>
            </p>
          ) : null}
        </div>
      ) : null}

      <p className="text-muted-foreground text-xs">{t(($) => $.leveragedCarveNote)}</p>
      <div className="flex justify-end">
        <Button disabled={blocked} onClick={handleRedeem}>
          {redeem.isPending ? <UiLoader className="size-4" /> : null}
          {t(($) => $.leveragedRedeem)}
        </Button>
      </div>
      {!canSign ? <p className="text-muted-foreground text-xs">{t(($) => $.swapWatchOnly)}</p> : null}
    </div>
  )
}
