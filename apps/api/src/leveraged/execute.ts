// Execution layer for the leveraged keeper — builds, verifies, signs and
// lands the plan steps. Each step is an independent transaction: nothing is
// composed across providers, so a step failure is isolated and the next pass
// resumes cleanly from whatever state the chain is in.
//
// Verification stack, in order — a step only signs after passing all three:
//   1. structural: provider response shape + single-signer check
//   2. outcome: assertCustodySimulation — every custody token account
//      compared pre/post, undeclared debit or delegate/close/freeze fails
//   3. preflight: sendTransaction with skipPreflight false — the cluster
//      itself re-simulates before accepting
//
// Execution is gated behind FIMS_LEVERAGE_EXECUTE=1 — the shadow pass runs
// without it. The flag is the kill switch, not the safety: correctness comes
// from the verification stack and the tests.
import {
  type Address,
  address,
  createSolanaRpc,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Signature,
} from '@solana/kit'
import { assertCustodySimulation, custodialSigner, sendCustodialTransaction } from '../custodial.js'
import { rpcCall, rpcUrl } from '../solana-util.js'
import { asInstructionList, assertSafeYieldInstructions, toInstruction } from '../yield-placement.js'
import { USDC_MINT, USDG_MINT } from './config.js'
import type { LeverageExecutionPlan, LeverageStep } from './plan.js'
import type { LendPositionSnapshot } from './positions.js'

const JUP_LEND_API = () => process.env['JUPITER_LEND_API'] ?? 'https://api.jup.ag/lend/v1'
const JUP_SWAP_API = () => process.env['JUPITER_SWAP_API'] ?? 'https://api.jup.ag/swap/v1'
const KAMINO_KTX_API = () => process.env['KAMINO_KTX_API'] ?? 'https://api.kamino.finance/ktx'
const FETCH_MS = 20_000

export function leverageExecutionEnabled(): boolean {
  return process.env['FIMS_LEVERAGE_EXECUTE'] === '1'
}

function jupHeaders(): Record<string, string> {
  const key = process.env['JUPITER_API_KEY']
  if (!key) throw new Error('JUPITER_API_KEY missing')
  return { 'content-type': 'application/json', 'x-api-key': key }
}

// ---------------------------------------------------------------------------
// Provider transaction verification + signing + landing
// ---------------------------------------------------------------------------

// The decoded transaction must request exactly one signer: the custody
// wallet itself. A provider transaction demanding any other signature is not
// ours to sign — fail closed before any further inspection.
function assertSingleSigner(expectedSigner: Address, transaction: { messageBytes: object }): void {
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes as never)
  const signers = message.staticAccounts.slice(0, message.header.numSignerAccounts).map((account) => `${account}`)
  for (const signer of signers) {
    if (signer !== expectedSigner) {
      throw new Error(`provider transaction demands unexpected signer ${signer}`)
    }
  }
}

// Sign a provider-built transaction with the custodial key, then run the
// custody simulation guard, then land it. Returns the confirmed signature.
//
// The kit signer union has three mutually exclusive interfaces — the memory
// backend is a partial signer (signature dictionaries), the KMS backend a
// modifying signer (full transactions). Runtime-detect like a wallet adapter
// instead of pinning one.
export async function signAndSendProviderTransaction(txB64: string): Promise<Signature> {
  const signer = await custodialSigner()
  const wire = Uint8Array.from(atob(txB64), (char) => char.charCodeAt(0))

  const transaction = getTransactionDecoder().decode(wire)
  assertSingleSigner(signer.address, transaction)

  type PartialSignature = Readonly<Record<string, Uint8Array>>
  const detected = signer as unknown as {
    signTransactions?: (transactions: readonly unknown[]) => Promise<readonly PartialSignature[]>
    modifyAndSignTransactions?: (transactions: readonly unknown[]) => Promise<readonly (typeof transaction)[]>
  }

  let signedTransaction: typeof transaction
  if (detected.modifyAndSignTransactions) {
    const [signed] = await detected.modifyAndSignTransactions([transaction])
    if (!signed) throw new Error('modifying signer returned no transaction')
    signedTransaction = signed
  } else if (detected.signTransactions) {
    const [signatures] = await detected.signTransactions([transaction])
    signedTransaction = { ...transaction, signatures: { ...transaction.signatures, ...signatures } }
  } else {
    throw new Error('custodial signer implements neither signTransactions nor modifyAndSignTransactions')
  }

  const signedB64 = getBase64EncodedWireTransaction(signedTransaction)

  await assertCustodySimulation(signedB64, signer.address, {})

  const rpc = createSolanaRpc(rpcUrl())
  const signature = (await rpcCall(() =>
    rpc.sendTransaction(signedB64, { encoding: 'base64', skipPreflight: false }).send(),
  )) as Signature

  for (let attempt = 0; attempt < 40; attempt++) {
    const { value } = await rpcCall(() =>
      rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send(),
    )
    const status = value[0]
    if (status?.err) throw new Error(`leverage transaction failed on-chain: ${JSON.stringify(status.err)}`)
    if (status && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized')) {
      return signature
    }
    await new Promise((resolve) => setTimeout(resolve, 750))
  }
  throw new Error(`leverage transaction ${signature} never confirmed`)
}

// ---------------------------------------------------------------------------
// Step builders — one provider call per step, no cross-provider composition
// ---------------------------------------------------------------------------

async function postJson(url: string, payload: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(url, {
    body: JSON.stringify(payload),
    headers: jupHeaders(),
    method: 'POST',
    signal: AbortSignal.timeout(FETCH_MS),
  })
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
  return res.json()
}

// operate: colAmount/debtAmount in signed base units — positive borrows/deposits,
// negative repays/withdraws. Returns the unsigned base64 transaction.
export async function buildOperateTransaction(input: {
  vaultId: number
  positionId: number
  signer: string
  colAmountRaw: bigint
  debtAmountRaw: bigint
}): Promise<string> {
  const body = (await postJson(`${JUP_LEND_API()}/borrow/operate`, {
    colAmount: input.colAmountRaw.toString(),
    debtAmount: input.debtAmountRaw.toString(),
    positionId: input.positionId,
    signer: input.signer,
    vaultId: input.vaultId,
  })) as { transaction?: string }
  if (!body.transaction) throw new Error('operate API returned no transaction')
  return body.transaction
}

// swap: ExactIn quote → build. Ported from the Dashboard's production path.
export async function buildSwapTransaction(input: {
  inputMint: string
  outputMint: string
  amountRaw: bigint
  signer: string
  slippageBps: number
}): Promise<string> {
  const quoteUrl =
    `${JUP_SWAP_API()}/quote?inputMint=${input.inputMint}&outputMint=${input.outputMint}` +
    `&amount=${input.amountRaw}&slippageBps=${input.slippageBps}&swapMode=ExactIn`
  const quoteRes = await fetch(quoteUrl, { headers: jupHeaders(), signal: AbortSignal.timeout(FETCH_MS) })
  if (!quoteRes.ok) throw new Error(`jup quote → HTTP ${quoteRes.status}`)
  const quote = await quoteRes.json()

  const body = (await postJson(`${JUP_SWAP_API()}/swap`, {
    computeUnitPriceMicroLamports: 'auto',
    dynamicComputeUnitLimit: true,
    quoteResponse: quote,
    userPublicKey: input.signer,
  })) as { swapTransaction?: string }
  if (!body.swapTransaction) throw new Error('swap API returned no transaction')
  return body.swapTransaction
}

// kamino deposit/withdraw instructions for the shared USDG leg — same KTX
// payload shape the fims-usd yield placement uses in production.
export async function buildKaminoInstructionsPayload(
  action: 'deposit' | 'withdraw',
  amountUnits: number,
  wallet: string,
): Promise<unknown> {
  const market = process.env['FIMS_LEVERAGE_KAMINO_MARKET'] ?? process.env['FIMS_USD_YIELD_MARKET']
  const reserve = process.env['FIMS_LEVERAGE_KAMINO_RESERVE'] ?? process.env['FIMS_USD_YIELD_RESERVE']
  if (!market || !reserve) {
    throw new Error('FIMS_LEVERAGE_KAMINO_MARKET/RESERVE (or the FIMS_USD_YIELD fallback) are not configured')
  }
  const res = await fetch(`${KAMINO_KTX_API()}/klend/${action}-instructions`, {
    body: JSON.stringify({ amount: `${amountUnits}`, market, reserve, wallet }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
    signal: AbortSignal.timeout(FETCH_MS),
  })
  if (!res.ok) throw new Error(`kamino ktx → HTTP ${res.status}`)
  return res.json()
}

// Custody balance of a token mint in decimal units — parsed token accounts.
export async function custodyTokenBalance(mint: string, owner: string): Promise<number> {
  const rpc = createSolanaRpc(rpcUrl())
  const ata = (
    await import('@solana-program/token').then((mod) =>
      mod.findAssociatedTokenPda({
        mint: address(mint),
        owner: address(owner),
        tokenProgram: address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
      }),
    )
  )[0]
  const { value } = await rpcCall(() => rpc.getTokenAccountBalance(ata).send())
  return Number(value.amount) / 10 ** value.decimals
}

// ---------------------------------------------------------------------------
// Plan execution — steps in order, first failure stops the pass
// ---------------------------------------------------------------------------

export interface StepResult {
  step: LeverageStep
  signature: string | null
  error: string | null
}

export interface ExecutionReport {
  results: StepResult[]
  completed: boolean
}

const SWAP_SLIPPAGE_BPS = 50

// USD→raw debt units conversion with the live unit price — rounded down so a
// repay never asks for more than the decision intended.
export function usdToDebtRaw(usd: number, priceUsd: number, decimals: number): bigint {
  if (!(priceUsd > 0)) throw new Error('debt price unavailable')
  return BigInt(Math.floor((usd / priceUsd) * 10 ** decimals))
}

export async function executeLeveragePlan(
  plan: LeverageExecutionPlan,
  position: LendPositionSnapshot,
  owner: string,
): Promise<ExecutionReport> {
  const results: StepResult[] = []

  for (const step of plan.steps) {
    try {
      let signature: string

      if (step.type === 'lend-operate') {
        if (!step.debtDeltaUsd && !step.collateralDeltaUnits) throw new Error('operate step without any delta')
        const debtRaw = step.debtDeltaUsd
          ? usdToDebtRaw(Math.abs(step.debtDeltaUsd), position.debtPriceUsd, position.debtDecimals)
          : 0n
        const collateralUnits = step.collateralDeltaUnits ?? 0
        const collateralRaw = BigInt(Math.floor(Math.abs(collateralUnits) * 10 ** position.collateralDecimals))
        const tx = await buildOperateTransaction({
          // positive = deposit collateral / borrow, negative = withdraw / repay
          colAmountRaw: collateralUnits >= 0 ? collateralRaw : -collateralRaw,
          debtAmountRaw: (step.debtDeltaUsd ?? 0) >= 0 ? debtRaw : -debtRaw,
          positionId: position.positionId,
          signer: owner,
          vaultId: position.vaultId,
        })
        signature = await signAndSendProviderTransaction(tx)
      } else if (step.type === 'swap') {
        if (!step.swapAmountUnits || !step.swapPair) throw new Error('swap step missing amount or pair')
        const [inputMint, outputMint] = step.swapPair === 'usdc-usdg' ? [USDC_MINT, USDG_MINT] : [USDG_MINT, USDC_MINT]
        const amountRaw = BigInt(Math.floor(step.swapAmountUnits * 1e6))
        const tx = await buildSwapTransaction({
          amountRaw,
          inputMint,
          outputMint,
          signer: owner,
          slippageBps: SWAP_SLIPPAGE_BPS,
        })
        signature = await signAndSendProviderTransaction(tx)
      } else {
        // kamino deposit/withdraw: instructions composed through the custody
        // pipeline — allowlist-verified then guarded by simulation like the
        // fims-usd yield placements in production.
        const action = step.type === 'kamino-withdraw' ? 'withdraw' : 'deposit'
        // deposit uses the full custody USDG balance when the step carries
        // no explicit amount (post-swap exact amount is unknowable at plan
        // time); withdraw always carries its sizing.
        let units = step.usdgUnits ?? 0
        if (action === 'deposit' && !(units > 0)) {
          units = await custodyTokenBalance(USDG_MINT, owner)
        }
        if (!(units > 0)) throw new Error(`kamino ${action} with zero units`)
        const payload = await buildKaminoInstructionsPayload(action, units, owner)
        const instructions = asInstructionList(payload).map(toInstruction)
        await assertSafeYieldInstructions('kamino', instructions, address(owner))
        signature = (await sendCustodialTransaction(instructions)) as string
      }

      results.push({ error: null, signature, step })
    } catch (error) {
      results.push({
        error: error instanceof Error ? error.message : 'step failed',
        signature: null,
        step,
      })
      return { completed: false, results }
    }
  }

  return { completed: true, results }
}
