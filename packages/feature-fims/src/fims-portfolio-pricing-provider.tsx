import { useQueryClient } from '@tanstack/react-query'
import { useAccountActive } from '@workspace/db-react/use-account-active'
import {
  PortfolioLedgerContext,
  type PortfolioLedgerRow,
  type PortfolioLedgerSourceProps,
} from '@workspace/feature-portfolio/data-access/portfolio-ledger'
import {
  PortfolioMemberHeaderContext,
  type PortfolioMemberHeaderProps,
} from '@workspace/feature-portfolio/data-access/portfolio-member-header'
import {
  type PortfolioPricing,
  PortfolioPricingContext,
} from '@workspace/feature-portfolio/data-access/portfolio-pricing'
import { bigIntToDecimal } from '@workspace/solana-client/big-int-to-decimal'
import { MINT_EURC, MINT_PYUSD, MINT_USDC, MINT_USDS, MINT_USDT, NATIVE_MINT } from '@workspace/solana-client/constants'
import { fimsRetrySession, getFimsSessionFailure, onFimsSessionFailure } from '@workspace/solana-client/fims-session'
import { UiCard } from '@workspace/ui/components/ui-card'
import { UiLoader } from '@workspace/ui/components/ui-loader'
import { ellipsify } from '@workspace/ui/lib/ellipsify'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import {
  useFimsEndpoint,
  useFimsMember,
  useFimsMemberSummary,
  useFimsTokens,
  useFimsTransactions,
  useFimsUserHistoric,
} from './data-access/use-fims.tsx'
import { useFimsCurrency } from './data-access/use-fims-currency.tsx'
import { FimsUiMemberSummary } from './fims-ui-member-summary.tsx'
import { FimsUiPortfolioExtras } from './fims-ui-portfolio-extras.tsx'
import { FimsUiPrivacyCard } from './fims-ui-privacy-card.tsx'

// Feeds the portfolio with the protocol's own prices (the `tokens` table,
// EUR per unit) and the user's display currency: FiMs, FLiP and FiMsSOL have
// no Jupiter price, so without this they would count for zero.
export function FimsPortfolioPricingProvider({ children }: { children: ReactNode }) {
  const tokens = useFimsTokens()
  const { format, rates } = useFimsCurrency()

  const pricing = useMemo<PortfolioPricing>(() => {
    const priced = (tokens.data ?? []).flatMap((token) =>
      token.address && token.value !== null && token.value > 0
        ? [{ ...token, address: token.address, value: token.value }]
        : [],
    )
    return {
      format,
      metadata: new Map(
        priced.map((token) => [
          token.address,
          // decimals is a placeholder: FiMs prices come from `pricesEur`, no
          // consumer reads `metadata.decimals` for these mints. Keep it
          // explicit so a future balance formatter doesn't silently treat the
          // unit as whole tokens.
          { decimals: 0, icon: '', id: token.address, name: token.label, symbol: token.symbol, usdPrice: 0 },
        ]),
      ),
      pricesEur: new Map(priced.map((token) => [token.address, token.value])),
      usdPerEur: rates.usd,
    }
  }, [format, rates.usd, tokens.data])

  return <PortfolioPricingContext.Provider value={pricing}>{children}</PortfolioPricingContext.Provider>
}

// Ledger side of the portfolio injection: resolves the watched address to a
// member and streams its `transactions` rows + the symbol→mint map so the
// chain reader can build an exact EUR cost basis for protocol tokens.
function FimsLedgerSource({ address, children, enabled, signer }: PortfolioLedgerSourceProps) {
  // `enabled` carries the reader consent: until granted, NO signed
  // member/transactions request may leak "signer X reads target Y".
  const member = useFimsMember(address, signer, enabled)
  const transactions = useFimsTransactions(
    member.member ? { userId: member.member.id } : undefined,
    signer,
    // A watched non-member address must not fold every member's ledger
    // into its P&L — no member, no fetch, no rows.
    enabled && !!member.member,
  )
  const tokens = useFimsTokens()
  const data = useMemo(
    () => ({
      mintBySymbol: new Map(
        (tokens.data ?? []).flatMap((token) => (token.address ? [[token.symbol, token.address] as const] : [])),
      ),
      rows: (transactions.data ?? []) as PortfolioLedgerRow[],
    }),
    [tokens.data, transactions.data],
  )
  return <>{children(data)}</>
}

export function FimsPortfolioLedgerProvider({ children }: { children: ReactNode }) {
  return <PortfolioLedgerContext.Provider value={FimsLedgerSource}>{children}</PortfolioLedgerContext.Provider>
}

export const STABLE_MINTS = new Set<string>([MINT_EURC, MINT_PYUSD, MINT_USDC, MINT_USDS, MINT_USDT])

// Portfolio visuals injected at the top of the tokens tab. Allocation and
// risk are computed from the whole on-chain wallet, while the member summary
// only gates the protocol gains bar and performance chart.
function FimsMemberHeaderSource({ address, balances, balancesLoading }: PortfolioMemberHeaderProps) {
  const account = useAccountActive()
  const apiEndpoint = useFimsEndpoint()
  const queryClient = useQueryClient()
  const [sessionFailure, setSessionFailure] = useState(() =>
    account ? getFimsSessionFailure(apiEndpoint, account.publicKey) : null,
  )
  useEffect(() => {
    setSessionFailure(account ? getFimsSessionFailure(apiEndpoint, account.publicKey) : null)
    if (!account) return
    return onFimsSessionFailure((failure) => {
      if (failure.address === account.publicKey) setSessionFailure(failure)
    })
  }, [account, apiEndpoint])
  const { member } = useFimsMember(address, account)
  const summary = useFimsMemberSummary(member?.id, account)
  const historic = useFimsUserHistoric(member?.id, account)
  const tokens = useFimsTokens()
  const assets = useMemo(
    () =>
      balances.flatMap((item) => {
        if (item.valueEur === null || item.valueEur <= 0) return []
        const amount = bigIntToDecimal(item.balance, item.decimals)
        const token = (tokens.data ?? []).find((candidate) => candidate.address === item.mint)
        return [
          {
            mint: item.mint,
            priceEur: amount > 0 ? item.valueEur / amount : null,
            symbol: item.mint === NATIVE_MINT ? 'SOL' : (item.metadata?.symbol ?? ellipsify(item.mint)),
            valueEur: item.valueEur,
            volatility: STABLE_MINTS.has(item.mint) ? 0 : (token?.volatility ?? null),
          },
        ]
      }),
    [balances, tokens.data],
  )

  if (balancesLoading) {
    return (
      <UiCard>
        <div className="flex justify-center py-6">
          <UiLoader />
        </div>
      </UiCard>
    )
  }

  // A private member can disappear behind the anonymous fallback when the
  // sign-in was declined or rejected. Keep the recovery action in place of
  // the member-only gains bar while the wallet-wide visuals remain visible.
  const sessionRecovery =
    account && sessionFailure && (!member || !summary.data)
      ? {
          action: () => {
            fimsRetrySession(apiEndpoint, account.publicKey)
            setSessionFailure(null)
            void queryClient.invalidateQueries({ queryKey: ['fims'] })
          },
          reason: sessionFailure.reason,
        }
      : undefined

  return (
    <UiCard title={member?.name}>
      {member && summary.data ? <FimsUiMemberSummary summary={summary.data} /> : null}
      <FimsUiPrivacyCard balances={balances} />
      <FimsUiPortfolioExtras
        assets={assets}
        historic={historic.data ?? []}
        sessionRecovery={sessionRecovery}
        summary={member ? (summary.data ?? undefined) : undefined}
        tokens={tokens.data ?? []}
      />
    </UiCard>
  )
}

export function FimsPortfolioMemberHeaderProvider({ children }: { children: ReactNode }) {
  return (
    <PortfolioMemberHeaderContext.Provider value={FimsMemberHeaderSource}>
      {children}
    </PortfolioMemberHeaderContext.Provider>
  )
}
