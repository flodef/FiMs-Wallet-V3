import type { Address, Instruction, Signature, TransactionSigner } from '@solana/kit'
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
import { useMutation, useQuery } from '@tanstack/react-query'
import type { Account } from '@workspace/db/account/account'
import type { Network } from '@workspace/db/network/network'
import { useAccountGetTransactionSigner } from '@workspace/db-react/use-account-get-transaction-signer'
import { getAccountTransactionVersion } from '@workspace/db-react/use-connected-wallet-signer'
import { createGetOrCreateAtaInstruction } from '@workspace/solana-client/create-get-or-create-ata-instruction'
import { createTransferInstructionsSpl } from '@workspace/solana-client/create-transfer-instructions-spl'
import { getLatestBlockhash } from '@workspace/solana-client/get-latest-blockhash'
import type { SolanaClient } from '@workspace/solana-client/solana-client'
import { useSolanaClient } from '@workspace/solana-client-react/use-solana-client'
import { z } from 'zod'
import { FIMS_TONTINE_ADDRESS, FIMS_TREASURY_ADDRESS } from '../fims-constants.ts'
import type { FimsEarnPool, FimsEarnProduct } from '../fims-earn.ts'
import { earnDepositShares, earnReceiveFloor, earnWithdrawAssets } from '../fims-earn.ts'
import { getFimsPlatformFeeBps } from '../fims-fee-config.ts'
import { jupiterInstructionSchema, toKitIx } from './jupiter-wire.ts'
import { useSignAndSendTransaction } from './use-jupiter.tsx'

// ─── Épargne data access ────────────────────────────────────────────────────
// Deposit/withdraw instructions come straight from the Jupiter Lend Earn API
// (same public host as the swap API — CORS-enabled, no key). The composed
// transaction then goes through the exact same local inspection as swaps:
// simulated before signing, outflow budgeted to what the member entered,
// inflow floored at the pool-rate estimate. A tampered provider response
// cannot drain the wallet — at worst it fails inspection.

const JUPITER_EARN_API = 'https://api.jup.ag/lend/v1/earn'

const earnTokenSchema = z.object({
  address: z.string(),
  convertToAssets: z.string(),
  convertToShares: z.string(),
  totalRate: z.string(),
})

// Pool state (exchange rates + supply APY) for one épargne product. Rates
// drift upward with yield — 60s staleness only moves the quote by dust.
export function useFimsEarnPool(product: FimsEarnProduct | null) {
  return useQuery({
    enabled: !!product,
    queryFn: async (): Promise<FimsEarnPool> => {
      const res = await fetch(`${JUPITER_EARN_API}/tokens`)
      if (!res.ok) {
        throw new Error(`Jupiter earn tokens failed: ${res.status}`)
      }
      const rows = z.array(earnTokenSchema).parse(await res.json())
      const row = rows.find((r) => r.address === product?.mint)
      if (!row) {
        throw new Error(`${product?.symbol ?? '?'} not found in Jupiter earn tokens`)
      }
      return {
        convertToAssets: BigInt(row.convertToAssets),
        convertToShares: BigInt(row.convertToShares),
        rateBps: Number(row.totalRate),
      }
    },
    queryKey: ['fims', 'earn-pool', product?.mint],
    staleTime: 60_000,
  })
}

const earnInstructionsSchema = z.object({ instructions: z.array(jupiterInstructionSchema) })

async function fetchEarnInstructions({
  action,
  amount,
  asset,
  signer,
}: {
  action: 'deposit' | 'withdraw'
  amount: bigint
  asset: string
  signer: string
}): Promise<Instruction[]> {
  const res = await fetch(`${JUPITER_EARN_API}/${action}-instructions`, {
    body: JSON.stringify({ amount: String(amount), asset, signer }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  })
  if (!res.ok) {
    throw new Error(`Jupiter earn ${action} failed: ${res.status}`)
  }
  return earnInstructionsSchema.parse(await res.json()).instructions.map(toKitIx)
}

// Compile our own instruction list into a base64 wire transaction. Unlike
// swaps there is no Jupiter build response to borrow a blockhash or lookup
// tables from — the épargne transactions are small enough to inline every
// account, so compression is unnecessary at either version.
async function compileEarnWire({
  client,
  instructions,
  payer,
  version,
}: {
  client: SolanaClient
  instructions: Instruction[]
  payer: Address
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

// In-kind transfer of a token to a protocol recipient (tontine / treasury),
// creating the recipient ATA on first use — same pattern as the swap carve.
async function buildProtocolTransferInstructions({
  amount,
  client,
  destination,
  mint,
  transactionSigner,
}: {
  amount: bigint
  client: SolanaClient
  destination: string
  mint: Address
  transactionSigner: TransactionSigner
}): Promise<Instruction[]> {
  const mintInfo = await fetchMint(client.rpc, mint)
  return createTransferInstructionsSpl({
    decimals: mintInfo.data.decimals,
    mint,
    recipients: [{ amount, destination: address(destination) }],
    tokenProgram: mintInfo.programAddress,
    transactionSigner,
  })
}

// Deposit `amount` raw asset units: the operating fee leaves in-kind to the
// treasury and the rest is deposited into the pool. No carve — the input is
// a par stable, there is never a gain on it.
export function useFimsEarnDeposit({ account, network }: { account: Account; network: Network }) {
  const client = useSolanaClient({ network })
  const getTransactionSigner = useAccountGetTransactionSigner({ account })
  const signAndSend = useSignAndSendTransaction({ account, network })

  return useMutation({
    mutationFn: async ({
      amount,
      pool,
      product,
    }: {
      amount: bigint
      pool: FimsEarnPool
      product: FimsEarnProduct
    }): Promise<Signature> => {
      const transactionSigner = await getTransactionSigner()
      const fee = (amount * BigInt(getFimsPlatformFeeBps())) / 10_000n
      const depositAmount = amount - fee
      if (depositAmount <= 0n) {
        throw new Error('amount too small to cover the operating fee')
      }
      const instructions: Instruction[] = []
      if (fee > 0n) {
        instructions.push(
          ...(await buildProtocolTransferInstructions({
            amount: fee,
            client,
            destination: FIMS_TREASURY_ADDRESS,
            mint: address(product.assetMint),
            transactionSigner,
          })),
        )
      }
      // The member's share-token ATA must exist for the deposit — Jupiter's
      // instructions do not create it (simulation-proven: the deposit fails
      // with recipient-token-account uninitialized otherwise).
      const shareMint = await fetchMint(client.rpc, address(product.mint))
      const [, createShareAta] = await createGetOrCreateAtaInstruction({
        mint: address(product.mint),
        owner: address(account.publicKey),
        tokenProgram: shareMint.programAddress,
        transactionSigner,
      })
      instructions.push(createShareAta)
      instructions.push(
        ...(await fetchEarnInstructions({
          action: 'deposit',
          amount: depositAmount,
          asset: product.assetMint,
          signer: account.publicKey,
        })),
      )
      const wire = await compileEarnWire({
        client,
        instructions,
        payer: address(account.publicKey),
        version: getAccountTransactionVersion(account),
      })
      return signAndSend(
        wire,
        { amount, mint: address(product.assetMint) },
        { amount: earnReceiveFloor(earnDepositShares(pool, depositAmount)), mint: address(product.mint) },
      )
    },
  })
}

// Withdraw `amount` raw share units: the tontine carve and the operating fee
// leave in-kind on the share token, the remainder is redeemed for the asset.
export function useFimsEarnWithdraw({ account, network }: { account: Account; network: Network }) {
  const client = useSolanaClient({ network })
  const getTransactionSigner = useAccountGetTransactionSigner({ account })
  const signAndSend = useSignAndSendTransaction({ account, network })

  return useMutation({
    mutationFn: async ({
      amount,
      carveAmount,
      feeAmount,
      pool,
      product,
    }: {
      amount: bigint
      carveAmount: bigint
      feeAmount: bigint
      pool: FimsEarnPool
      product: FimsEarnProduct
    }): Promise<Signature> => {
      const transactionSigner = await getTransactionSigner()
      const redeemAmount = amount - carveAmount - feeAmount
      if (redeemAmount <= 0n) {
        throw new Error('amount too small to cover carve and fee')
      }
      const instructions: Instruction[] = []
      for (const [part, destination] of [
        [carveAmount, FIMS_TONTINE_ADDRESS],
        [feeAmount, FIMS_TREASURY_ADDRESS],
      ] as const) {
        if (part > 0n) {
          instructions.push(
            ...(await buildProtocolTransferInstructions({
              amount: part,
              client,
              destination,
              mint: address(product.mint),
              transactionSigner,
            })),
          )
        }
      }
      // The member's asset ATA must exist for the redeem proceeds — same
      // uninitialized-recipient failure otherwise.
      const assetMint = await fetchMint(client.rpc, address(product.assetMint))
      const [, createAssetAta] = await createGetOrCreateAtaInstruction({
        mint: address(product.assetMint),
        owner: address(account.publicKey),
        tokenProgram: assetMint.programAddress,
        transactionSigner,
      })
      instructions.push(createAssetAta)
      instructions.push(
        ...(await fetchEarnInstructions({
          action: 'withdraw',
          amount: redeemAmount,
          asset: product.assetMint,
          signer: account.publicKey,
        })),
      )
      const wire = await compileEarnWire({
        client,
        instructions,
        payer: address(account.publicKey),
        version: getAccountTransactionVersion(account),
      })
      return signAndSend(
        wire,
        { amount, mint: address(product.mint) },
        { amount: earnReceiveFloor(earnWithdrawAssets(pool, redeemAmount)), mint: address(product.assetMint) },
      )
    },
  })
}
