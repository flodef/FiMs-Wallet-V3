import type { Signature } from '@solana/kit'
import { address } from '@solana/kit'
import { fetchMint } from '@solana-program/token'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { Account } from '@workspace/db/account/account'
import type { Network } from '@workspace/db/network/network'
import { useAccountGetTransactionSigner } from '@workspace/db-react/use-account-get-transaction-signer'
import { getAccountTransactionVersion } from '@workspace/db-react/use-connected-wallet-signer'
import { createTransferInstructionsSpl } from '@workspace/solana-client/create-transfer-instructions-spl'
import { useSolanaClient } from '@workspace/solana-client-react/use-solana-client'
import { FIMS_KNOWN_MINTS } from '../fims-constants.ts'
import { useFimsSignedFetch } from './use-fims.tsx'
import { compileWire, postWhenFinalized } from './use-fims-wrapped.tsx'
import { useSignAndSendTransaction } from './use-jupiter.tsx'

// ─── Leveraged FSOL/FLiP redeem ─────────────────────────────────────────────
// The member sends FSOL/FLiP back to the custody wallet; the server verifies
// the transfer, burns the net units, routes the tontine carve in kind and
// delivers the collateral (JLP/JupSOL) 1:1 in units of underlying — either
// immediately from the float or queued while the keeper unwinds positions.
// There is no conversion fee and no price oracle in the conversion: the
// tokens ARE the collateral claim.

export interface FimsLeveragedProductInfo {
  collateralDecimals: number
  collateralMint: string
  collateralSymbol: string
  mint: string
  symbol: 'FLiP' | 'FSOL'
  wrappedDecimals: number
}

// Client mirror of the server registry (leveraged/config.ts) — the mints are
// fixed mainnet constants already known to the wallet.
export const FIMS_LEVERAGED_PRODUCTS: FimsLeveragedProductInfo[] = [
  {
    collateralDecimals: 6,
    collateralMint: FIMS_KNOWN_MINTS['JLP'] as string,
    collateralSymbol: 'JLP',
    mint: FIMS_KNOWN_MINTS['FLiP'] as string,
    symbol: 'FLiP',
    wrappedDecimals: 9,
  },
  {
    collateralDecimals: 9,
    collateralMint: FIMS_KNOWN_MINTS['JUPSOL'] as string,
    collateralSymbol: 'JupSOL',
    mint: FIMS_KNOWN_MINTS['FSOL'] as string,
    symbol: 'FSOL',
    wrappedDecimals: 9,
  },
]

export interface FimsLeveragedRedeemResult {
  custodialSignature: string
  transactions: unknown[]
}

export function useFimsLeveragedRedeem({ account, network }: { account: Account; network: Network }) {
  const client = useSolanaClient({ network })
  const getTransactionSigner = useAccountGetTransactionSigner({ account })
  const signAndSend = useSignAndSendTransaction({ account, network })
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      amount,
      custody,
      mint,
    }: {
      amount: bigint
      custody: string
      mint: string
    }): Promise<{ result: FimsLeveragedRedeemResult; signature: Signature }> => {
      const transactionSigner = await getTransactionSigner()
      const mintInfo = await fetchMint(client.rpc, address(mint))
      const instructions = await createTransferInstructionsSpl({
        decimals: mintInfo.data.decimals,
        mint: address(mint),
        recipients: [{ amount, destination: address(custody) }],
        tokenProgram: mintInfo.programAddress,
        transactionSigner,
      })
      const wire = await compileWire({
        client,
        instructions,
        payer: address(account.publicKey),
        version: getAccountTransactionVersion(account),
      })
      const signature = await signAndSend(
        wire,
        { amount, mint: address(mint) },
        // Nothing comes back inside this transaction — the collateral is
        // delivered in the custodial settlement transaction (or later by
        // the keeper when the redeem queues).
        { amount: 0n, mint: address(mint) },
      )
      const result = await postWhenFinalized(() =>
        signedFetch<FimsLeveragedRedeemResult>('POST', '/leveraged/redeem', { signature }),
      )
      await queryClient.invalidateQueries({ queryKey: ['fims'] })
      return { result, signature }
    },
  })
}
