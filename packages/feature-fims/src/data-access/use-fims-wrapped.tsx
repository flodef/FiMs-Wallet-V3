import type { Instruction, Signature } from '@solana/kit'
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  estimateAndSetResourceLimitsFactory,
  estimateResourceLimitsFactory,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit'
import { fetchMint } from '@solana-program/token'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Account } from '@workspace/db/account/account'
import type { Network } from '@workspace/db/network/network'
import { useAccountGetTransactionSigner } from '@workspace/db-react/use-account-get-transaction-signer'
import { getAccountTransactionVersion } from '@workspace/db-react/use-connected-wallet-signer'
import { createTransferInstructionsSpl } from '@workspace/solana-client/create-transfer-instructions-spl'
import { getLatestBlockhash } from '@workspace/solana-client/get-latest-blockhash'
import type { SolanaClient } from '@workspace/solana-client/solana-client'
import { useSolanaClient } from '@workspace/solana-client-react/use-solana-client'
import { FimsApiError, fimsGet } from '../fims-api.ts'
import { useFimsEndpoint, useFimsSignedFetch } from './use-fims.tsx'
import { useSignAndSendTransaction } from './use-jupiter.tsx'

// ─── Wrapped (custodial) products — FUSD ────────────────────────────────────
// The deposit/redeem legs are plain transfers of the backing (or product)
// token to the custody wallet; the server verifies the transfer on-chain
// and settles the conversion custodially (mint or burn+payout). No carve
// or fee rides client-side: the conversion fee is inside the server-side
// rate and the tontine carve is enforced in custody at settlement — that
// is the whole point of the custodial design.

export interface FimsWrappedConfig {
  custody: null | string
  products: { backingMint: string; backingPerShare: null | number; id: string; mint: string; symbol: string }[]
}

export function useFimsWrappedConfig() {
  const apiEndpoint = useFimsEndpoint()
  return useQuery({
    queryFn: () => fimsGet<FimsWrappedConfig>(apiEndpoint, '/wrapped'),
    queryKey: ['fims', 'wrapped-config'],
    staleTime: 300_000,
  })
}

export interface FimsWrappedResult {
  custodialSignature: string
  transactions: unknown[]
}

export async function compileWire({
  client,
  instructions,
  payer,
  version,
}: {
  client: SolanaClient
  instructions: Instruction[]
  payer: ReturnType<typeof address>
  version: 0 | 1
}): Promise<string> {
  const latestBlockhash = await getLatestBlockhash(client)
  const estimateAndSet = estimateAndSetResourceLimitsFactory(estimateResourceLimitsFactory({ rpc: client.rpc }))
  const message = await estimateAndSet(
    pipe(
      createTransactionMessage({ version }),
      (tx) => setTransactionMessageFeePayer(payer, tx),
      (tx) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, tx),
      (tx) => appendTransactionMessageInstructions(instructions, tx),
    ),
  )
  return getBase64EncodedWireTransaction(compileTransaction(message))
}

// The server only accepts FINALIZED transfers — right after the member's
// confirmation the leg can still be merely confirmed, so the first post can
// race finality. Retry the (idempotent) verification call a handful of
// times: the server deduplicates by signature, so a retried post is free.
export async function postWhenFinalized<T>(post: () => Promise<T>, attempts = 8): Promise<T> {
  let lastError: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      return await post()
    } catch (error) {
      lastError = error
      const unfinalized =
        error instanceof FimsApiError && error.status === 400 && /not found|finalized/i.test(error.message)
      // A queued redeem is a terminal answer, not an error to retry through.
      if (!unfinalized) throw error
      await new Promise((resolve) => setTimeout(resolve, 3000))
    }
  }
  throw lastError
}

// A liquidity-short redeem is registered in the awaiting_liquidity queue and
// the endpoint answers 503 with a "queued" reason — a terminal pending state
// for the member, not a failure. The keeper settles the queue automatically.
export function isQueuedRedeemError(error: unknown): boolean {
  return error instanceof FimsApiError && error.status === 503 && /queued/i.test(error.message)
}

function useFimsWrappedTransfer({ account, network }: { account: Account; network: Network }) {
  const client = useSolanaClient({ network })
  const getTransactionSigner = useAccountGetTransactionSigner({ account })
  const signAndSend = useSignAndSendTransaction({ account, network })
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      amount,
      custody,
      direction,
      mint,
    }: {
      amount: bigint
      custody: string
      direction: 'deposit' | 'redeem'
      mint: string
    }): Promise<{ result: FimsWrappedResult; signature: Signature }> => {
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
        // Nothing comes back inside this transaction — the conversion
        // settles server-side in a second, custodial transaction.
        { amount: 0n, mint: address(mint) },
      )
      const result = await postWhenFinalized(() =>
        signedFetch<FimsWrappedResult>('POST', `/wrapped/${direction}`, { signature }),
      )
      await queryClient.invalidateQueries({ queryKey: ['fims'] })
      return { result, signature }
    },
  })
}

export const useFimsWrappedDeposit = useFimsWrappedTransfer
export const useFimsWrappedRedeem = useFimsWrappedTransfer
