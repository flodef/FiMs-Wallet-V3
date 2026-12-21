// cspell:ignore ABCDEFGHJKLMNPQRSTUVWXY Zabcdefghijkmnopqrstuvwxyz
// Strategy delegate — the off-chain keeper for the fims-strategy vault.
//
// Solana programs cannot wake themselves: this service turns an on-chain
// deposit record into a finished position. A cron (cron-job.org) POSTs
// /fims/strategy/delegate-run every minute; each pass:
//
//   1. scans `member_deposit` PDAs with `pending > 0`
//   2. issues share tokens at the configured decimal scale (`issue_shares`) FIRST — the member's payout
//      never depends on the protocol placements succeeding
//   3. places the collateral: jl_operate (Jupiter Lend operate via the
//      instructions API), swap borrow→stable (Jupiter swap-instructions),
//      kamino_flow supply (Kamino KTX) — every step is recorded in
//      `strategy_ops` so a failed pass is retried and visible
//
// The hot key lives in STRATEGY_DELEGATE_KEYPAIR (same format as
// CUSTODIAL_KEYPAIR). It can only drive whitelisted CPIs — the program's
// post-conditions do the safety work, not this service.
import { timingSafeEqual } from 'node:crypto'
import {
  type Address,
  address,
  appendTransactionMessageInstructions,
  type Base64EncodedBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  type Instruction,
  pipe,
  type Signature,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type TransactionSigner,
} from '@solana/kit'
import { getTransferSolInstruction } from '@solana-program/system'
import { fetchMint, getCreateAssociatedTokenIdempotentInstruction } from '@solana-program/token'
import { and, desc, eq, sql } from 'drizzle-orm'
import { keeperLocks, prices, strategyOps, tokens, userHistoric } from './db/schema.js'
import type { Db } from './db/service.js'
import { envBigint, envInt } from './env.js'
import { createBackendSigner } from './signer.js'
import { fetchProviderInstructions, formatTokenUnits, rpcCall, rpcUrl, tokenBalance } from './solana-util.js'

import {
  addressToBytes,
  anchorDisc,
  borshBytes,
  bytes,
  concat,
  encodeBase58,
  i64,
  type MemberDepositParsed,
  memberAta,
  memberDepositDisc,
  POSITION_LEN,
  POSITION_MINT_OFF,
  parseMemberDeposit,
  parseStrategyState,
  positionPda,
  RO,
  RW,
  SIGNER,
  STRATEGY_PROGRAM_ID,
  type StrategyConfigParsed,
  type StrategyStateParsed,
  statePda,
  u8,
  u64,
  vaultAta,
  vaultPda,
} from './strategy-codec.js'

export { STRATEGY_PROGRAM_ID } from './strategy-codec.js'

const TOKEN_PROGRAM_ID = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const TOKEN_2022_PROGRAM_ID = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb')

// mint → owning token program (legacy SPL or Token-2022, e.g. FLiP), cached
// per process — ATA derivations and the token_program metas depend on it.
const tokenProgramCache = new Map<string, Address>()
export async function mintTokenProgram(rpc: ReturnType<typeof createSolanaRpc>, mint: Address): Promise<Address> {
  const cached = tokenProgramCache.get(mint)
  if (cached) return cached
  const info = await fetchMint(rpc, mint)
  const program = info.programAddress
  if (program !== TOKEN_PROGRAM_ID && program !== TOKEN_2022_PROGRAM_ID) {
    throw new Error(`mint ${mint} lives under unexpected program ${program}`)
  }
  tokenProgramCache.set(mint, program)
  return program
}

const JUPITER_API = () => process.env['JUPITER_API'] ?? 'https://lite-api.jup.ag'
const KAMINO_KTX_API = () => process.env['KAMINO_KTX_API'] ?? 'https://api.kamino.finance/ktx'
// Fraction of collateral value borrowed per deposit, in bps (default 50%).
const targetLtvBps = () => envInt('STRATEGY_LTV_BPS', 5000)
// Minimal clean float rule: keep STRATEGY_FLOAT_BPS of the estimated total
// collateral (current idle plus the collateral leg implied by program-originated
// debt principal). It needs no per-deposit placement records and converges to
// a small operational float instead of compounding dust.
const strategyFloatBps = () => envInt('STRATEGY_FLOAT_BPS', 1000)
const minPlacementUnits = () => envBigint('STRATEGY_MIN_PLACEMENT', 1_000_000n)
// Pending deposits older than this make /strategy/status return unhealthy.
const alertAgeSecs = () => envInt('STRATEGY_ALERT_SECS', 900)

// ---------------------------------------------------------------------------
// base58 + borsh helpers (kept sync so parsers stay trivially testable)
// ---------------------------------------------------------------------------

interface RawInstruction {
  programId: string
  accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[]
  data: string // base64
}

type ProviderAccount =
  | { pubkey: string; isSigner: boolean; isWritable: boolean }
  | { address: string; role: number | string }

type ProviderInstruction = Omit<RawInstruction, 'accounts' | 'programId'> & {
  accounts: ProviderAccount[]
  programId?: string
  programAddress?: string
}

function normalizeProviderAccount(account: ProviderAccount): RawInstruction['accounts'][number] {
  if ('pubkey' in account) return account
  const role = account.role
  const numeric = typeof role === 'number' ? role : null
  const text = String(role).toLowerCase()
  const isSigner = numeric !== null ? numeric >= 2 : text.includes('signer')
  const isWritable = numeric !== null ? numeric % 2 === 1 : text.includes('writable')
  return { isSigner, isWritable, pubkey: account.address }
}

function normalizeProviderInstruction(ix: ProviderInstruction): RawInstruction {
  const programId = ix.programId ?? ix.programAddress
  if (!programId) throw new Error('provider instruction missing program id')
  return { accounts: ix.accounts.map(normalizeProviderAccount), data: ix.data, programId }
}

const OPERATE_DISC = Uint8Array.of(217, 106, 208, 99, 116, 151, 42, 135)
const KLEND_DEPOSIT_DISC = Uint8Array.of(216, 224, 191, 27, 204, 151, 102, 175)
const KLEND_WITHDRAW_DISC = Uint8Array.of(235, 52, 119, 152, 149, 197, 20, 7)
const KLEND_INIT_USER_METADATA_DISC = '75a9b045c5170fa2'
const KLEND_INIT_DISCS = new Set([
  KLEND_INIT_USER_METADATA_DISC, // init_user_metadata
  'fb0ae74c1b0b9f60', // init_obligation
  '883f0fbad398a8a4', // init_obligation_farms_for_reserve
])
const KLEND_FLOW_DISCS = new Set([
  Buffer.from(KLEND_DEPOSIT_DISC).toString('hex'),
  Buffer.from(KLEND_WITHDRAW_DISC).toString('hex'),
])
const KLEND_REFRESH_DISCS = new Set([
  '02da8aeb4fc91966', // refresh_reserve
  '218493e497c04859', // refresh_obligation
])
const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111'
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
const LOOKUP_TABLE_PROGRAM = 'AddressLookupTab1e1111111111111111111111111'
// Fluid vaults-program setup instructions (sha256("global:<name>")[..8]). Their
// first account is a payer-only signer with no authority over anything, so the
// delegate can safely pay instead of the vault.
const FLUID_SETUP_DISCS = new Set([
  '160d3e8d4959b21d', // init_tick
  '386e79a998f156b7', // init_tick_id_liquidation
  'a25b3917e45d6f15', // init_branch
  'ce6c92f514008dd0', // init_tick_has_debt_array
])
// init_position must be signed by the future position owner — it can never be
// delegate-paid, so the position is bootstrapped outside the program instead
// (see solana-programs/DEPLOY.md).
const FLUID_INIT_POSITION_DISC = 'c5140a0161a0b15b'

function rawData(ix: RawInstruction): Uint8Array {
  return bytes(ix.data)
}

function discHex(data: Uint8Array): string {
  return Buffer.from(data.slice(0, 8)).toString('hex')
}

function readI128Le(data: Uint8Array, offset: number): bigint {
  const view = new DataView(data.buffer, data.byteOffset + offset)
  const low = view.getBigUint64(0, true)
  const high = view.getBigInt64(8, true)
  return (high << 64n) + low
}

/** Local validation of a Jupiter Lend operate instruction before the vault
 *  signs it: exact program, discriminator and declared new_col/new_debt. */
export function validateOperateProviderInstruction(
  ix: RawInstruction,
  vaultsProgram: Address,
  colDelta: bigint,
  debtDelta: bigint,
): void {
  if (ix.programId !== vaultsProgram) throw new Error('operate instruction is not on the configured vaults program')
  const data = rawData(ix)
  if (Buffer.from(data.slice(0, 8)).compare(Buffer.from(OPERATE_DISC)) !== 0) {
    throw new Error('operate instruction discriminator mismatch')
  }
  if (readI128Le(data, 8) !== colDelta || readI128Le(data, 24) !== debtDelta) {
    throw new Error('operate instruction deltas do not match the declared operation')
  }
}

/** Local validation of a Kamino provider instruction: the only instructions
 *  ever wrapped are the three setup instructions or the two v2 flow legs. */
export function validateKaminoProviderInstruction(ix: RawInstruction, kaminoProgram: Address, allowInit = false): void {
  if (ix.programId !== kaminoProgram) throw new Error('kamino instruction is not on the configured klend program')
  const disc = discHex(rawData(ix))
  const allowed = allowInit ? KLEND_INIT_DISCS.has(disc) : KLEND_FLOW_DISCS.has(disc)
  if (!allowed) throw new Error(`unexpected kamino instruction discriminator ${disc}`)
}

/** Outer ix for jl_operate/swap/kamino_flow: named ProtocolOp accounts, then
 *  the inner ix's accounts (all non-signer — cpi_whitelisted re-marks the
 *  vault), then the callee program as the LAST account. */
async function protocolIx(
  caller: Address,
  ixName: string,
  args: Uint8Array,
  inner: RawInstruction,
): Promise<Instruction> {
  return {
    accounts: [
      { address: caller, role: SIGNER },
      { address: await statePda(), role: RW },
      { address: await vaultPda(), role: RW },
      ...inner.accounts.map((a) => ({
        address: address(a.pubkey),
        role: a.isWritable ? RW : RO,
      })),
      { address: address(inner.programId), role: RO },
    ],
    data: concat([await anchorDisc(ixName), args, borshBytes(bytes(inner.data))]),
    programAddress: STRATEGY_PROGRAM_ID,
  }
}

export async function jlOperateIx(
  caller: Address,
  strategyIndex: number,
  colDelta: bigint,
  debtDelta: bigint,
  inner: RawInstruction,
): Promise<Instruction> {
  return protocolIx(caller, 'jl_operate', concat([u8(strategyIndex), i64(colDelta), i64(debtDelta)]), inner)
}

export async function swapIx(
  caller: Address,
  inMint: Address,
  outMint: Address,
  amount: bigint,
  minOut: bigint,
  inner: RawInstruction,
): Promise<Instruction> {
  return protocolIx(
    caller,
    'swap',
    concat([addressToBytes(inMint), addressToBytes(outMint), u64(amount), u64(minOut)]),
    inner,
  )
}

export async function kaminoFlowIx(
  caller: Address,
  strategyIndex: number,
  direction: 'supply' | 'withdraw',
  amount: bigint,
  inner: RawInstruction,
): Promise<Instruction> {
  return protocolIx(
    caller,
    'kamino_flow',
    concat([u8(strategyIndex), u8(direction === 'supply' ? 0 : 1), u64(amount)]),
    inner,
  )
}

export async function kaminoInitIx(
  caller: Address,
  strategyIndex: number,
  inner: RawInstruction,
): Promise<Instruction> {
  return protocolIx(caller, 'kamino_init', u8(strategyIndex), inner)
}

/** issue_shares(amount): delegate pays share tokens to the deposit record's
 *  member ATA — destination is derived on-chain from the deposit PDA. */
export async function issueSharesIx(
  caller: Address,
  deposit: MemberDepositParsed,
  depositPda: Address,
  strategy: StrategyConfigParsed,
  amount: bigint,
  tokenProgram: Address,
): Promise<Instruction> {
  return {
    accounts: [
      { address: caller, role: SIGNER },
      { address: await statePda(), role: RW },
      { address: await vaultPda(), role: RW },
      { address: depositPda, role: RW },
      { address: await vaultAta(strategy.shareMint, tokenProgram), role: RW },
      { address: await memberAta(deposit.member, strategy.shareMint, tokenProgram), role: RW },
      { address: tokenProgram, role: RO },
      { address: strategy.shareMint, role: RO },
      { address: strategy.collateralMint, role: RO },
    ],
    data: concat([await anchorDisc('issue_shares'), u64(amount)]),
    programAddress: STRATEGY_PROGRAM_ID,
  }
}

// ---------------------------------------------------------------------------
// delegate signer + tx send (same pattern as custodial.ts)
// ---------------------------------------------------------------------------

function delegateSecretKey(): Uint8Array {
  const raw = process.env['STRATEGY_DELEGATE_KEYPAIR']
  if (!raw) throw new Error('STRATEGY_DELEGATE_KEYPAIR is not configured')
  const bytes = raw.trim().startsWith('[')
    ? Uint8Array.from(JSON.parse(raw) as number[])
    : Uint8Array.from(addressToBytes(raw.trim() as Address))
  if (bytes.length !== 64) throw new Error('STRATEGY_DELEGATE_KEYPAIR must be a 64-byte secret key')
  return bytes
}

let delegateSignerPromise: Promise<TransactionSigner> | undefined
function delegateSigner(): Promise<TransactionSigner> {
  delegateSignerPromise ??= createBackendSigner('STRATEGY_DELEGATE', delegateSecretKey)
  return delegateSignerPromise
}

async function sendDelegateTx(ixs: Instruction[]): Promise<Signature> {
  const signer = await delegateSigner()
  const rpc = createSolanaRpc(rpcUrl())
  const { value: latestBlockhash } = await rpcCall(() => rpc.getLatestBlockhash().send())
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (tx) => appendTransactionMessageInstructions(ixs, tx),
    (tx) => setTransactionMessageFeePayerSigner(signer, tx),
    (tx) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, tx),
  )
  const signed = await signTransactionMessageWithSigners(message)
  const wire = getBase64EncodedWireTransaction(signed)
  const signature = (await rpcCall(() =>
    rpc.sendTransaction(wire, { encoding: 'base64', skipPreflight: false }).send(),
  )) as Signature
  for (let attempt = 0; attempt < 40; attempt++) {
    const { value } = await rpcCall(() =>
      rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send(),
    )
    const status = value[0]
    if (status?.err) throw new Error(`delegate transaction failed: ${JSON.stringify(status.err)}`)
    if (status && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized')) {
      return signature
    }
    await new Promise((resolve) => setTimeout(resolve, 750))
  }
  throw new Error(`delegate transaction not confirmed: ${signature}`)
}

// ---------------------------------------------------------------------------
// chain reads
// ---------------------------------------------------------------------------

export async function readStrategyState(rpc = createSolanaRpc(rpcUrl())): Promise<StrategyStateParsed | null> {
  const stateAddr = await statePda()
  const res = await rpcCall(() => rpc.getAccountInfo(stateAddr, { encoding: 'base64' }).send())
  const data = res.value?.data
  // Account absent = program not initialized yet (pre-deploy). Null, not a
  // throw: the keeper pass must survive it — the tontine reconcile, queued
  // redeem settlement and price syncs piggyback on the same cron tick and
  // are unrelated to the strategy program. RPC failures still throw.
  if (!data) return null
  return parseStrategyState(typeof data === 'string' ? bytes(data) : bytes(data[0]))
}

export interface PendingDeposit extends MemberDepositParsed {
  pda: Address
}

export async function listPendingDeposits(rpc = createSolanaRpc(rpcUrl())): Promise<PendingDeposit[]> {
  const disc = await memberDepositDisc()
  const accounts = await rpcCall(() =>
    rpc
      .getProgramAccounts(STRATEGY_PROGRAM_ID, {
        encoding: 'base64',
        filters: [
          {
            memcmp: {
              bytes: Buffer.from(disc).toString('base64') as Base64EncodedBytes,
              encoding: 'base64',
              offset: 0n,
            },
          },
        ],
      })
      .send(),
  )
  return accounts
    .map((a: { account: { data: unknown }; pubkey: Address }) => ({
      ...parseMemberDeposit(bytes((a.account.data as [string, string])[0] ?? (a.account.data as string))),
      pda: a.pubkey,
    }))
    .filter((d: PendingDeposit) => d.pending > 0n)
}

function rawToKitIx(ix: RawInstruction): Instruction {
  return {
    accounts: ix.accounts.map((account) => ({
      address: address(account.pubkey),
      role: account.isSigner ? (account.isWritable ? 3 : 2) : account.isWritable ? RW : RO,
    })),
    data: bytes(ix.data),
    programAddress: address(ix.programId),
  }
}

function assertNoVaultSignedPreInstruction(ixs: RawInstruction[], vault: Address, provider: string): void {
  if (ixs.some((ix) => ix.accounts.some((account) => account.pubkey === vault && account.isSigner))) {
    throw new Error(`${provider} pre-instruction requires the vault signature outside the program wrapper`)
  }
}

/** Sanitize provider setup instructions before the delegate signs them.
 *  Compute-unit limits are bounded, priority fees are dropped (the cron
 *  retries instead of paying for inclusion), and ATA creates are rewritten
 *  so the delegate — never the vault — pays the rent. Kamino refresh legs
 *  are the only protocol-specific top-level instructions accepted. */
export async function sanitizeProviderPreInstructions(
  ixs: RawInstruction[],
  vault: Address,
  delegate: Address,
  provider: string,
  kaminoProgram?: Address,
): Promise<RawInstruction[]> {
  const out: RawInstruction[] = []
  for (const ix of ixs) {
    if (ix.programId === COMPUTE_BUDGET_PROGRAM) {
      const data = rawData(ix)
      // Keep only SetComputeUnitLimit (tag 2 + u32 LE), bounded to the per-tx
      // maximum. SetComputeUnitPrice and every priority-fee variant are dropped.
      if (data.length === 5 && data[0] === 2) {
        const units = new DataView(data.buffer, data.byteOffset + 1).getUint32(0, true)
        if (units > 1_400_000) throw new Error(`${provider} compute-unit limit exceeds 1.4M`)
        out.push(ix)
      }
      continue
    }
    if (ix.programId === ATA_PROGRAM) {
      const data = rawData(ix)
      if (data.length !== 1 || data[0] !== 1) throw new Error(`${provider} ATA setup is not CreateIdempotent`)
      if (ix.accounts.length < 6) throw new Error(`${provider} ATA setup has malformed metas`)
      const [, ata, owner, mint, , tokenProgram] = ix.accounts
      if (!ata || !owner || !mint || !tokenProgram) throw new Error(`${provider} ATA setup has malformed metas`)
      if (owner.pubkey !== vault) throw new Error(`${provider} ATA setup creates an account for ${owner.pubkey}`)
      if (tokenProgram.pubkey !== TOKEN_PROGRAM_ID && tokenProgram.pubkey !== TOKEN_2022_PROGRAM_ID) {
        throw new Error(`${provider} ATA setup uses unexpected token program ${tokenProgram.pubkey}`)
      }
      const expected = await vaultAta(address(mint.pubkey), address(tokenProgram.pubkey))
      if (ata.pubkey !== expected) throw new Error(`${provider} ATA setup derives the wrong vault ATA`)
      out.push({
        ...ix,
        accounts: ix.accounts.map((account, index) =>
          index === 0 ? { isSigner: true, isWritable: true, pubkey: delegate } : { ...account, isSigner: false },
        ),
      })
      continue
    }
    if (kaminoProgram && ix.programId === kaminoProgram && KLEND_REFRESH_DISCS.has(kaminoDisc(ix))) {
      out.push(ix)
      continue
    }
    if (ix.programId === LOOKUP_TABLE_PROGRAM) {
      throw new Error(`${provider} lookup-table setup requires the vault signature outside the program wrapper`)
    }
    throw new Error(`${provider} returned unsupported pre-instruction on ${ix.programId}`)
  }
  assertNoVaultSignedPreInstruction(out, vault, provider)
  return out
}

// ---------------------------------------------------------------------------
// protocol instruction providers — the same "return raw instructions" APIs
// the wallet already trusts for yield placement
// ---------------------------------------------------------------------------

async function fetchInstructions(url: string, payload: Record<string, unknown>): Promise<RawInstruction[]> {
  return ((await fetchProviderInstructions(url, payload)) as ProviderInstruction[]).map(normalizeProviderInstruction)
}

interface OperateProviderResult {
  operate: RawInstruction
  preInstructions: RawInstruction[]
}

/** Jupiter Lend `operate`. Exactly one vaults-program instruction must carry
 * the operate discriminator — it is validated locally (exact declared deltas)
 * and wrapped through jl_operate. Every other vaults-program instruction must
 * be one of the four tick/branch setup instructions: their first account is a
 * payer-only signer with no authority, so it is rewritten to the delegate and
 * the instruction is sent top-level. init_position can never be delegate-paid
 * (the future position owner must sign) — positions are bootstrapped outside
 * the program, see solana-programs/DEPLOY.md. The final pre-instruction set
 * keeps the provider's order so setup instructions land before the operate. */
export async function jupiterOperateInstruction(
  strategy: StrategyConfigParsed,
  vault: Address,
  delegate: Address,
  colAmount: bigint,
  debtAmount: bigint,
): Promise<OperateProviderResult> {
  const ixs = await fetchInstructions(`${JUPITER_API()}/lend/v1/borrow/operate-instructions`, {
    colAmount: colAmount.toString(),
    debtAmount: debtAmount.toString(),
    positionId: Number(strategy.positionId),
    positionOwner: vault,
    signer: vault,
    vaultId: Number(strategy.vaultId),
  })
  const operateDiscHex = Buffer.from(OPERATE_DISC).toString('hex')
  const operateIndexes = ixs.flatMap((ix, index) =>
    ix.programId === strategy.vaultsProgram && discHex(rawData(ix)) === operateDiscHex ? [index] : [],
  )
  if (operateIndexes.length !== 1) {
    throw new Error(`operate-instructions returned ${operateIndexes.length} operate instructions`)
  }
  const operateIndex = operateIndexes[0] ?? 0
  const operate = ixs[operateIndex]
  if (!operate) throw new Error('operate-instructions returned no operate instruction')
  validateOperateProviderInstruction(operate, strategy.vaultsProgram, colAmount, debtAmount)
  const preInstructions: RawInstruction[] = []
  for (const [index, ix] of ixs.entries()) {
    if (index === operateIndex) continue
    if (ix.programId === strategy.vaultsProgram) {
      const disc = discHex(rawData(ix))
      if (disc === FLUID_INIT_POSITION_DISC) {
        throw new Error(
          'operate-instructions returned init_position — it must be signed by the position owner and cannot be delegate-paid; create the position outside the program per the bootstrap procedure in solana-programs/DEPLOY.md',
        )
      }
      if (!FLUID_SETUP_DISCS.has(disc)) {
        throw new Error(`operate-instructions returned unsupported vaults-program instruction ${disc}`)
      }
      if (ix.accounts.length === 0) {
        throw new Error(`operate-instructions vaults setup instruction ${disc} has no payer account`)
      }
      // The payer-only first account carries no authority: the delegate pays
      // the setup rent instead of the vault.
      preInstructions.push({
        ...ix,
        accounts: ix.accounts.map((account, accountIndex) =>
          accountIndex === 0 ? { isSigner: true, isWritable: true, pubkey: delegate } : account,
        ),
      })
      continue
    }
    preInstructions.push(...(await sanitizeProviderPreInstructions([ix], vault, delegate, 'operate')))
  }
  assertNoVaultSignedPreInstruction(preInstructions, vault, 'operate')
  return { operate, preInstructions }
}

interface SwapProviderResult {
  inner: RawInstruction
  minOut: bigint
  preInstructions: RawInstruction[]
}

/** Jupiter v2 quote + swap-instructions. The vault-signed swap instruction
 * is extracted explicitly (never "the last ix") and the quote floor is the
 * program's min_out post-condition. */
async function jupiterSwapInstruction(
  vault: Address,
  delegate: Address,
  inMint: Address,
  outMint: Address,
  amount: bigint,
  slippageBps: number,
): Promise<SwapProviderResult> {
  const quoteUrl = new URL(`${JUPITER_API()}/swap/v2/quote`)
  quoteUrl.searchParams.set('inputMint', inMint)
  quoteUrl.searchParams.set('outputMint', outMint)
  quoteUrl.searchParams.set('amount', amount.toString())
  quoteUrl.searchParams.set('slippageBps', String(slippageBps))
  quoteUrl.searchParams.set('transactionVersion', '0')
  const quoteRes = await fetch(quoteUrl)
  if (!quoteRes.ok) throw new Error(`jupiter quote ${quoteRes.status}`)
  const quote = (await quoteRes.json()) as Record<string, unknown> & { otherAmountThreshold?: string }
  const swapRes = await fetch(`${JUPITER_API()}/swap/v2/swap-instructions`, {
    body: JSON.stringify({ quoteResponse: quote, taker: vault }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  })
  if (!swapRes.ok) throw new Error(`jupiter swap-instructions ${swapRes.status}`)
  const body = (await swapRes.json()) as {
    computeBudgetInstructions?: ProviderInstruction[]
    setupInstructions?: ProviderInstruction[]
    swapInstruction?: ProviderInstruction
    cleanupInstruction?: ProviderInstruction | null
    otherInstructions?: ProviderInstruction[]
  }
  if (!body.swapInstruction) throw new Error('jupiter v2 returned no swapInstruction')
  const swap = normalizeProviderInstruction(body.swapInstruction)
  if (!swap.accounts.some((account) => account.pubkey === vault && account.isSigner)) {
    throw new Error('jupiter v2 swap instruction is not vault-signed — cannot wrap it for the PDA')
  }
  if (!quote.otherAmountThreshold || BigInt(quote.otherAmountThreshold) === 0n) {
    throw new Error('jupiter quote missing otherAmountThreshold — refusing to swap without a floor')
  }
  const preInstructions = await sanitizeProviderPreInstructions(
    [
      ...(body.computeBudgetInstructions ?? []),
      ...(body.setupInstructions ?? []),
      ...(body.cleanupInstruction ? [body.cleanupInstruction] : []),
      ...(body.otherInstructions ?? []),
    ].map(normalizeProviderInstruction),
    vault,
    delegate,
    'jupiter swap',
  )
  return { inner: swap, minOut: BigInt(quote.otherAmountThreshold), preInstructions }
}

interface KaminoDepositPlan {
  deposit: RawInstruction
  initInstructions: RawInstruction[]
  preInstructions: RawInstruction[]
}

function kaminoDisc(ix: RawInstruction): string {
  return discHex(rawData(ix))
}

/** klend's init_user_metadata takes a `user_lookup_table: Pubkey` borsh arg
 *  (bytes 8..40). The vault deliberately never creates a lookup table — the
 *  value is only stored in the UserMetadata account and never read by the
 *  deposit/withdraw instructions — so the arg is rewritten to the zero pubkey
 *  before the instruction is wrapped into kamino_init. */
function zeroUserMetadataLookupTable(ix: RawInstruction): RawInstruction {
  const data = Uint8Array.from(rawData(ix))
  if (data.length !== 40) {
    throw new Error(`kamino init_user_metadata data length is ${data.length}, expected exactly 40 — refusing to wrap`)
  }
  data.fill(0, 8, 40)
  return { ...ix, data: Buffer.from(data).toString('base64') }
}

/** Kamino KTX deposit plan, split into setup instructions (wrapped through
 *  kamino_init), refresh/setup instructions safe to send top-level, and the
 *  final validated deposit leg. Lookup-table instructions are dropped
 *  silently: they only exist to create the vault's LUT, which we deliberately
 *  skip (the generic sanitizer still rejects them for every other provider). */
export async function kaminoDepositInstruction(
  strategy: StrategyConfigParsed,
  vault: Address,
  delegate: Address,
  amount: bigint,
  decimals: number,
): Promise<KaminoDepositPlan> {
  const market = strategy.kaminoMarket
  const reserve = strategy.kaminoReserve
  const ixs = await fetchInstructions(`${KAMINO_KTX_API()}/klend/deposit-instructions`, {
    amount: formatTokenUnits(amount, decimals),
    market,
    reserve,
    wallet: vault,
  })
  const depositCandidates = ixs.filter((ix) => kaminoDisc(ix) === Buffer.from(KLEND_DEPOSIT_DISC).toString('hex'))
  if (depositCandidates.length !== 1) {
    throw new Error(`kamino returned ${depositCandidates.length} deposit instructions`)
  }
  const deposit = depositCandidates[0]
  if (!deposit) throw new Error('kamino returned no deposit instruction')
  const initInstructions: RawInstruction[] = []
  const rest: RawInstruction[] = []
  for (const ix of ixs) {
    if (ix === deposit) continue
    // The vault never creates a lookup table — drop silently, kamino path only.
    if (ix.programId === LOOKUP_TABLE_PROGRAM) continue
    if (KLEND_INIT_DISCS.has(kaminoDisc(ix))) {
      initInstructions.push(kaminoDisc(ix) === KLEND_INIT_USER_METADATA_DISC ? zeroUserMetadataLookupTable(ix) : ix)
      continue
    }
    rest.push(ix)
  }
  // ATA creates are rewritten inside the sanitizer so the delegate — never
  // the vault — pays any rent; refresh legs are the only klend pre-instructions.
  const preInstructions = await sanitizeProviderPreInstructions(rest, vault, delegate, 'kamino', strategy.kaminoProgram)
  return { deposit, initInstructions, preInstructions }
}

// ---------------------------------------------------------------------------
// orchestration
// ---------------------------------------------------------------------------

export interface DelegatePassReport {
  deposits: {
    member: Address
    strategy: number
    pending: string
    issueSignature?: string
    opsSignatures?: string[]
    error?: string
  }[]
  strategies?: {
    actions: string[]
    error?: string
    signatures: string[]
    strategy: number
  }[]
  skipped?: string
}

// A pass can outlive the 1-minute cron cadence — without a lock two isolates
// would race the same deposits and double-issue/double-place. The TTL lease
// self-heals: a crashed holder's lock expires instead of sticking forever.
const KEEPER_LEASE_MS = 5 * 60 * 1000

async function acquireKeeperLease(db: Db, name: string): Promise<string | null> {
  const owner = `${Date.now()}-${Math.random().toString(36).slice(2)}`
  const until = new Date(Date.now() + KEEPER_LEASE_MS)
  const rows = (
    await db.execute(sql`
      INSERT INTO keeper_locks (name, expires_at, owner) VALUES (${name}, ${until.toISOString()}, ${owner})
      ON CONFLICT (name) DO UPDATE SET expires_at = ${until.toISOString()}, owner = ${owner}
      WHERE keeper_locks.expires_at < NOW()
      RETURNING name
    `)
  ).rows as { name: string }[]
  return rows.length ? owner : null
}

async function releaseKeeperLease(db: Db, name: string, owner: string): Promise<void> {
  await db
    .update(keeperLocks)
    .set({ expiresAt: new Date(0) })
    .where(and(eq(keeperLocks.name, name), eq(keeperLocks.owner, owner)))
}

// Soft mutex for keeper-only jobs. Returns null when another isolate holds
// the lease — the caller skips its run this tick. Note the lease only
// serializes keeper work: anything else that can move the same rows still
// needs its own atomic transition.
export async function withKeeperLease<T>(db: Db, name: string, fn: () => Promise<T>): Promise<T | null> {
  const owner = await acquireKeeperLease(db, name)
  if (!owner) return null
  try {
    return await fn()
  } finally {
    await releaseKeeperLease(db, name, owner).catch((error) =>
      console.warn('keeper lease release failed — lease expires on its TTL', error),
    )
  }
}

/** One delegate pass: issue share tokens for every recorded deposit, then
 *  place the collateral through the protocol pipeline. Issuance runs FIRST —
 *  the member's collateral-denominated payout is a program-level guarantee and must not wait on
 *  Jupiter/Kamino availability. */
export async function runStrategyPass(db: Db): Promise<DelegatePassReport> {
  const result = await withKeeperLease(db, 'strategy-delegate', () => runStrategyPassUnlocked(db))
  return result ?? { deposits: [], skipped: 'another pass is running' }
}

async function runStrategyPassUnlocked(db: Db): Promise<DelegatePassReport> {
  const signer = await delegateSigner()
  const rpc = createSolanaRpc(rpcUrl())
  const state = await readStrategyState(rpc)
  if (!state) return { deposits: [], skipped: 'program not initialized' }
  if (state.delegate !== signer.address) {
    throw new Error(`delegate key mismatch: signer=${signer.address} state.delegate=${state.delegate}`)
  }
  if (state.paused) return { deposits: [], skipped: 'paused' }

  const deposits = await listPendingDeposits(rpc)
  const report: DelegatePassReport = { deposits: [], strategies: [] }

  // 1. Issuance is strictly deposit-driven and runs first: the member's
  // share payout never waits on Jupiter/Kamino placement availability.
  for (const deposit of deposits) {
    const entry: DelegatePassReport['deposits'][number] = {
      member: deposit.member,
      pending: deposit.pending.toString(),
      strategy: deposit.strategyIndex,
    }
    report.deposits.push(entry)
    const strategy = state.strategies[deposit.strategyIndex]
    if (!strategy) {
      entry.error = `unknown strategy index ${deposit.strategyIndex}`
      await recordOp(db, deposit, 'failed', entry.error)
      continue
    }
    try {
      const shareTokenProgram = await mintTokenProgram(rpc, strategy.shareMint)
      entry.issueSignature = await sendDelegateTx([
        getCreateAssociatedTokenIdempotentInstruction({
          ata: await memberAta(deposit.member, strategy.shareMint, shareTokenProgram),
          mint: strategy.shareMint,
          owner: deposit.member,
          payer: signer,
          tokenProgram: shareTokenProgram,
        }),
        await issueSharesIx(signer.address, deposit, deposit.pda, strategy, deposit.pending, shareTokenProgram),
      ])
      await recordOp(db, deposit, 'issued', undefined, entry.issueSignature)
    } catch (error) {
      entry.error = `issue_shares: ${error instanceof Error ? error.message : error}`
      await recordOp(db, deposit, 'failed', entry.error)
    }
  }

  // 2. Placement is balance-driven and idempotent. It does not depend on a
  // per-deposit success row: every pass recomputes the idle collateral from
  // the vault ATA minus the on-chain unissued pending reserve. Re-read state
  // after issuance so pending_total reflects the shares just issued.
  const placementState = (await readStrategyState(rpc)) ?? state
  for (const [strategyIndex, strategy] of placementState.strategies.entries()) {
    const strategyEntry: NonNullable<DelegatePassReport['strategies']>[number] = {
      actions: [],
      signatures: [],
      strategy: strategyIndex,
    }
    report.strategies?.push(strategyEntry)
    const synthetic = {
      collateralMint: strategy.collateralMint,
      issued: 0n,
      member: signer.address,
      pda: `placement-${strategyIndex}` as Address,
      pending: 0n,
      shareMint: strategy.shareMint,
      strategyIndex,
    } as PendingDeposit
    try {
      const result = await rebalanceStrategy(signer, placementState, strategy, strategyIndex)
      strategyEntry.actions = result.actions
      strategyEntry.signatures = result.signatures
      synthetic.pending = result.idleCollateral
      if (result.signatures.length > 0) {
        await recordOp(db, synthetic, 'placed', undefined, undefined, result.signatures.join(','))
      }
    } catch (error) {
      strategyEntry.error = error instanceof Error ? error.message : String(error)
      await recordOp(db, synthetic, 'failed', strategyEntry.error)
    }
  }
  return report
}

async function recordOp(
  db: Db,
  deposit: PendingDeposit,
  status: 'issued' | 'placed' | 'failed' | 'pending',
  error?: string,
  issueSignature?: string,
  opsSignature?: string,
): Promise<void> {
  await db
    .insert(strategyOps)
    .values({
      collateralAmount: deposit.pending.toString(),
      depositPda: deposit.pda,
      error: error ?? null,
      issueSignature: issueSignature ?? null,
      member: deposit.member,
      opsSignature: opsSignature ?? null,
      status,
      strategyIndex: deposit.strategyIndex,
    })
    .onConflictDoUpdate({
      set: {
        collateralAmount: deposit.pending.toString(),
        error: error ?? null,
        issueSignature: issueSignature ?? null,
        opsSignature: opsSignature ?? null,
        status,
        updatedAt: new Date(),
      },
      target: strategyOps.depositPda,
    })
}

interface RebalanceResult {
  actions: string[]
  idleCollateral: bigint
  signatures: string[]
}

const DEFAULT_PUBKEY = '11111111111111111111111111111111'
const KAMINO_INIT_RENT_LAMPORTS = 50_000_000n

function hasKaminoLeg(strategy: StrategyConfigParsed): boolean {
  return (
    strategy.kaminoProgram !== DEFAULT_PUBKEY &&
    strategy.kaminoMarket !== DEFAULT_PUBKEY &&
    strategy.kaminoReserve !== DEFAULT_PUBKEY
  )
}

async function executeOperate(
  signer: TransactionSigner,
  strategy: StrategyConfigParsed,
  strategyIndex: number,
  colDelta: bigint,
  debtDelta: bigint,
): Promise<string> {
  const vault = await vaultPda()
  const { operate, preInstructions } = await jupiterOperateInstruction(
    strategy,
    vault,
    signer.address,
    colDelta,
    debtDelta,
  )
  return sendDelegateTx([
    ...preInstructions.map(rawToKitIx),
    await jlOperateIx(signer.address, strategyIndex, colDelta, debtDelta, operate),
  ])
}

async function executeSwap(
  signer: TransactionSigner,
  inMint: Address,
  outMint: Address,
  amount: bigint,
): Promise<string | null> {
  if (amount <= 0n) return null
  const vault = await vaultPda()
  const { inner, minOut, preInstructions } = await jupiterSwapInstruction(
    vault,
    signer.address,
    inMint,
    outMint,
    amount,
    50,
  )
  return sendDelegateTx([
    ...preInstructions.map(rawToKitIx),
    await swapIx(signer.address, inMint, outMint, amount, minOut, inner),
  ])
}

async function ensureVaultAtas(
  signer: TransactionSigner,
  rpc: ReturnType<typeof createSolanaRpc>,
  strategy: StrategyConfigParsed,
): Promise<void> {
  const vault = await vaultPda()
  const mints = [strategy.collateralMint, strategy.borrowMint, strategy.stableMint]
  const ixs = []
  for (const mint of new Set(mints)) {
    const tokenProgram = await mintTokenProgram(rpc, mint)
    ixs.push(
      getCreateAssociatedTokenIdempotentInstruction({
        ata: await vaultAta(mint, tokenProgram),
        mint,
        owner: vault,
        payer: signer,
        tokenProgram,
      }),
    )
  }
  await sendDelegateTx(ixs)
}

async function executeKaminoSetupAndSupply(
  signer: TransactionSigner,
  rpc: ReturnType<typeof createSolanaRpc>,
  strategy: StrategyConfigParsed,
  strategyIndex: number,
): Promise<string[]> {
  if (!hasKaminoLeg(strategy)) return []
  const vault = await vaultPda()
  const stableTokenProgram = await mintTokenProgram(rpc, strategy.stableMint)
  const stableAta = await vaultAta(strategy.stableMint, stableTokenProgram)
  const stableBalance = await strategyTokenBalance(stableAta)
  if (stableBalance <= 0n) return []

  const plan = await kaminoDepositInstruction(
    strategy,
    vault,
    signer.address,
    stableBalance,
    await mintDecimals(strategy.stableMint),
  )
  validateKaminoProviderInstruction(plan.deposit, strategy.kaminoProgram)
  const signatures: string[] = []

  // KTX may keep returning setup instructions even after a successful first
  // pass. Re-running an init for an existing account would revert, so only
  // wrap the setup legs whose created account is still missing. Indexes come
  // from the pinned klend account order: user_metadata[2], obligation[2],
  // obligation_farm[6].
  const initTargetIndexes: Record<string, number> = {
    '75a9b045c5170fa2': 2,
    '883f0fbad398a8a4': 6,
    fb0ae74c1b0b9f60: 2,
  }
  const missingInitInstructions: RawInstruction[] = []
  for (const init of plan.initInstructions) {
    const targetIndex = initTargetIndexes[kaminoDisc(init)]
    const target = targetIndex === undefined ? undefined : init.accounts[targetIndex]?.pubkey
    if (!target) throw new Error(`kamino init instruction missing its created account at index ${targetIndex}`)
    const existing = await rpcCall(() => rpc.getAccountInfo(address(target), { encoding: 'base64' }).send())
    if (!existing.value) missingInitInstructions.push(init)
  }

  if (missingInitInstructions.length > 0) {
    // klend rent is paid by the vault because every created account belongs
    // to the vault. The delegate only fronts the missing amount; the program
    // bounds and window-charges the actual drop at KAMINO_INIT_MAX_LAMPORTS.
    const balance = (await rpcCall(() => rpc.getBalance(vault).send())).value
    const missing =
      KAMINO_INIT_RENT_LAMPORTS - (balance > KAMINO_INIT_RENT_LAMPORTS ? KAMINO_INIT_RENT_LAMPORTS : balance)
    const setupIxs: Instruction[] = []
    if (missing > 0n) {
      setupIxs.push(getTransferSolInstruction({ amount: missing, destination: vault, source: signer }))
    }
    for (const init of missingInitInstructions) {
      validateKaminoProviderInstruction(init, strategy.kaminoProgram, true)
      setupIxs.push(await kaminoInitIx(signer.address, strategyIndex, init))
    }
    signatures.push(await sendDelegateTx(setupIxs))
  }

  signatures.push(
    await sendDelegateTx([
      ...plan.preInstructions.map(rawToKitIx),
      await kaminoFlowIx(signer.address, strategyIndex, 'supply', stableBalance, plan.deposit),
    ]),
  )
  return signatures
}

async function kaminoWithdrawPlan(
  strategy: StrategyConfigParsed,
  vault: Address,
  delegate: Address,
  amount: bigint,
  decimals: number,
): Promise<{ preInstructions: RawInstruction[]; withdraw: RawInstruction }> {
  const ixs = await fetchInstructions(`${KAMINO_KTX_API()}/klend/withdraw-instructions`, {
    amount: formatTokenUnits(amount, decimals),
    market: strategy.kaminoMarket,
    reserve: strategy.kaminoReserve,
    wallet: vault,
  })
  const withdrawCandidates = ixs.filter((ix) => kaminoDisc(ix) === Buffer.from(KLEND_WITHDRAW_DISC).toString('hex'))
  if (withdrawCandidates.length !== 1) {
    throw new Error(`kamino returned ${withdrawCandidates.length} withdraw instructions`)
  }
  const withdraw = withdrawCandidates[0]
  if (!withdraw) throw new Error('kamino returned no withdraw instruction')
  validateKaminoProviderInstruction(withdraw, strategy.kaminoProgram)
  const preInstructions = await sanitizeProviderPreInstructions(
    ixs.filter((ix) => ix !== withdraw),
    vault,
    delegate,
    'kamino withdraw',
    strategy.kaminoProgram,
  )
  return { preInstructions, withdraw }
}

/** Balance-driven, idempotent placement. Float target is STRATEGY_FLOAT_BPS
 * of total collateral, approximated as current idle collateral plus the
 * collateral equivalent of the program-originated debt principal. */
async function rebalanceStrategy(
  signer: TransactionSigner,
  state: StrategyStateParsed,
  strategy: StrategyConfigParsed,
  strategyIndex: number,
): Promise<RebalanceResult> {
  const signatures: string[] = []
  const actions: string[] = []
  const vault = await vaultPda()
  const rpc = createSolanaRpc(rpcUrl())
  await ensureVaultAtas(signer, rpc, strategy)

  const collateralTokenProgram = await mintTokenProgram(rpc, strategy.collateralMint)
  const borrowTokenProgram = await mintTokenProgram(rpc, strategy.borrowMint)
  const stableTokenProgram = await mintTokenProgram(rpc, strategy.stableMint)
  const collateralAta = await vaultAta(strategy.collateralMint, collateralTokenProgram)
  const borrowAta = await vaultAta(strategy.borrowMint, borrowTokenProgram)
  const stableAta = await vaultAta(strategy.stableMint, stableTokenProgram)

  const collateralBalance = await strategyTokenBalance(collateralAta)
  const pending = state.pendingTotal[strategyIndex] ?? 0n
  const idle = collateralBalance > pending ? collateralBalance - pending : 0n
  const principalDebt = state.strategyDebt[strategyIndex] ?? 0n
  const placedCollateralEstimate = principalDebt > 0n ? await collateralUnitsForDebt(strategy, principalDebt) : 0n
  const totalCollateral = idle + placedCollateralEstimate
  const floatTarget = (totalCollateral * BigInt(strategyFloatBps())) / 10_000n
  const minPlacement = minPlacementUnits()

  if (idle > floatTarget + minPlacement) {
    const placeAmount = idle - floatTarget
    const debtAmount = await borrowUnits(strategy, placeAmount)
    signatures.push(await executeOperate(signer, strategy, strategyIndex, placeAmount, debtAmount))
    actions.push(`placed ${placeAmount} collateral + ${debtAmount} debt`)
  } else if (idle < floatTarget / 2n && principalDebt > 0n && hasKaminoLeg(strategy)) {
    const wantedCollateral = floatTarget - idle
    const unwindTarget = wantedCollateral < placedCollateralEstimate ? wantedCollateral : placedCollateralEstimate
    if (unwindTarget > minPlacement) {
      const repayTarget = await borrowUnits(strategy, unwindTarget)
      const withdraw = await kaminoWithdrawPlan(
        strategy,
        vault,
        signer.address,
        repayTarget,
        await mintDecimals(strategy.stableMint),
      )
      signatures.push(
        await sendDelegateTx([
          ...withdraw.preInstructions.map(rawToKitIx),
          await kaminoFlowIx(signer.address, strategyIndex, 'withdraw', repayTarget, withdraw.withdraw),
        ]),
      )
      actions.push(`withdrew ${repayTarget} stable from kamino`)

      const stableBalance = await strategyTokenBalance(stableAta)
      const sig = await executeSwap(signer, strategy.stableMint, strategy.borrowMint, stableBalance)
      if (sig) signatures.push(sig)
      const borrowBalance = await strategyTokenBalance(borrowAta)
      const repay = borrowBalance < repayTarget ? borrowBalance : repayTarget
      if (repay > 0n) {
        const collateralOut = (unwindTarget * repay) / repayTarget
        if (collateralOut > 0n) {
          signatures.push(await executeOperate(signer, strategy, strategyIndex, -collateralOut, -repay))
          actions.push(`unwound ${collateralOut} collateral / repaid ${repay}`)
        }
      }
    }
  } else {
    actions.push('within float band')
  }

  // Sweep any residual borrow-mint inventory into the yield stable. This is
  // deliberately balance-driven too: a failed pass leaves no untracked leg.
  const borrowBalance = await strategyTokenBalance(borrowAta)
  const swapSig = await executeSwap(signer, strategy.borrowMint, strategy.stableMint, borrowBalance)
  if (swapSig) {
    signatures.push(swapSig)
    actions.push(`swapped ${borrowBalance} borrow mint to stable`)
  }

  signatures.push(...(await executeKaminoSetupAndSupply(signer, rpc, strategy, strategyIndex)))
  return { actions, idleCollateral: idle, signatures }
}

async function strategyTokenBalance(ata: Address): Promise<bigint> {
  const rpc = createSolanaRpc(rpcUrl())
  return tokenBalance(rpc, ata)
}

async function mintDecimals(mint: Address): Promise<number> {
  const rpc = createSolanaRpc(rpcUrl())
  const res = await rpcCall(() => rpc.getAccountInfo(mint, { encoding: 'base64' }).send())
  const raw = res.value?.data
  if (!raw) throw new Error(`mint ${mint} not found`)
  const data = typeof raw === 'string' ? bytes(raw) : bytes(raw[0])
  return data[44] ?? 0 // SPL mint decimals offset
}

/** Collateral value → borrow-mint units at the configured LTV. Prices come
 *  from the Jupiter price API so JUPSOL→USDT is valued at market. */
async function borrowUnits(strategy: StrategyConfigParsed, collateralAmount: bigint): Promise<bigint> {
  const res = await fetch(`${JUPITER_API()}/price/v3?ids=${strategy.collateralMint},${strategy.borrowMint}`)
  if (!res.ok) throw new Error(`price api ${res.status}`)
  const json = (await res.json()) as Record<string, { usdPrice?: number }>
  const colPrice = json[strategy.collateralMint]?.usdPrice
  const debtPrice = json[strategy.borrowMint]?.usdPrice
  if (!colPrice || !debtPrice) throw new Error('price api missing mint prices')
  const [decCol, decDebt] = await Promise.all([
    mintDecimals(strategy.collateralMint),
    mintDecimals(strategy.borrowMint),
  ])
  const value = Number(collateralAmount) / 10 ** decCol
  const debt = (value * colPrice * targetLtvBps()) / 10_000 / debtPrice
  return BigInt(Math.floor(debt * 10 ** decDebt))
}

/** Borrow-mint principal → collateral units at the configured LTV, the inverse
 * of borrowUnits. Used only to estimate the placed collateral leg for the
 * keeper float target; it is not an on-chain accounting input. */
async function collateralUnitsForDebt(strategy: StrategyConfigParsed, debtAmount: bigint): Promise<bigint> {
  const res = await fetch(`${JUPITER_API()}/price/v3?ids=${strategy.collateralMint},${strategy.borrowMint}`)
  if (!res.ok) throw new Error(`price api ${res.status}`)
  const json = (await res.json()) as Record<string, { usdPrice?: number }>
  const colPrice = json[strategy.collateralMint]?.usdPrice
  const debtPrice = json[strategy.borrowMint]?.usdPrice
  if (!colPrice || !debtPrice) throw new Error('price api missing mint prices')
  const [decCol, decDebt] = await Promise.all([
    mintDecimals(strategy.collateralMint),
    mintDecimals(strategy.borrowMint),
  ])
  const debtValue = (Number(debtAmount) / 10 ** decDebt) * debtPrice
  const collateral = debtValue / (colPrice * (targetLtvBps() / 10_000))
  return BigInt(Math.floor(collateral * 10 ** decCol))
}

// ---------------------------------------------------------------------------
// health — cron-job.org alerts on any non-200
// ---------------------------------------------------------------------------

export interface StrategyHealth {
  delegate: Address | undefined
  delegateLamports: number | undefined
  failedOps: number
  healthy: boolean
  issues: string[]
  pendingDeposits: number
  staleDeposits: number
}

export async function strategyHealth(db: Db): Promise<StrategyHealth> {
  const issues: string[] = []
  let delegate: Address | undefined
  let delegateLamports: number | undefined
  let pendingDeposits = 0
  let staleDeposits = 0

  try {
    const rpc = createSolanaRpc(rpcUrl())
    const state = await readStrategyState(rpc)
    // Null state = pre-deploy: the strategy-specific checks below are skipped
    // rather than reported — the monitor's value right now is the freshness /
    // quote / failed-ops canaries, and the deploy + initialize sequence is
    // verified manually anyway. Once initialized, state exists and the full
    // checks apply.
    if (state) {
      delegate = state.delegate
      if (state.paused) issues.push('strategy paused')
      if (state.pendingEta !== null) {
        issues.push(`config change scheduled, eta ${new Date(Number(state.pendingEta) * 1000).toISOString()}`)
      }
      if (state.proposedAdmin) issues.push(`admin rotation proposed: ${state.proposedAdmin}`)
      delegateLamports = Number((await rpc.getBalance(state.delegate).send()).value)
      if (delegateLamports < 1_000_000) issues.push(`delegate low on fees: ${delegateLamports} lamports`)

      const pending = await listPendingDeposits(rpc)
      pendingDeposits = pending.length
      const now = Date.now()
      for (const dep of pending) {
        const row = await db.query.strategyOps.findFirst({ where: eq(strategyOps.depositPda, dep.pda) })
        const ageSec = row ? (now - new Date(row.firstSeenAt).getTime()) / 1000 : 0
        if (!row || ageSec > alertAgeSecs()) staleDeposits++
      }
      if (staleDeposits > 0) issues.push(`${staleDeposits} deposit(s) pending longer than ${alertAgeSecs()}s`)

      // Position-account health: right owner, expected minimum size, and the
      // position NFT mint still where the program reads it. An upstream
      // upgrade that changed the layout turns delegate ops into reverts —
      // surface it here instead.
      for (const strategy of state.strategies) {
        const pda = await positionPda(strategy)
        const position = await rpc.getAccountInfo(pda, { encoding: 'base64' }).send()
        if (!position.value) {
          issues.push(`strategy ${strategy.positionId}: position account missing`)
          continue
        }
        if (position.value.owner !== strategy.vaultsProgram) {
          issues.push(`strategy ${strategy.positionId}: position owner changed`)
          continue
        }
        const data = Buffer.from(position.value.data[0], 'base64')
        if (data.length < POSITION_LEN) {
          issues.push(`strategy ${strategy.positionId}: position shrank to ${data.length}B`)
        } else if (
          encodeBase58(data.subarray(POSITION_MINT_OFF, POSITION_MINT_OFF + 32)) !== strategy.positionNftMint
        ) {
          issues.push(`strategy ${strategy.positionId}: position mint field drifted`)
        }
      }
    }
  } catch (error) {
    issues.push(`chain read failed: ${error instanceof Error ? error.message : error}`)
  }

  const failedOps = await db.query.strategyOps.findMany({ where: eq(strategyOps.status, 'failed') })
  if (failedOps.length > 0) issues.push(`${failedOps.length} failed op(s)`)

  // Data freshness: the community page and member P&L read `prices` and
  // `user_historic` — a silent ingest failure used to freeze them for weeks.
  // Both are fed ~daily (price sync twice a day, historic once); anything
  // older than two days means the feed is broken, not just late.
  const FRESHNESS_MS = 2 * 24 * 60 * 60 * 1000
  const now = Date.now()
  const [latestPrice, latestHistoric] = await Promise.all([
    db.query.prices.findFirst({ orderBy: desc(prices.date) }),
    db.query.userHistoric.findFirst({ orderBy: desc(userHistoric.date) }),
  ])
  if (!latestPrice || now - latestPrice.date.getTime() > FRESHNESS_MS) {
    issues.push(`prices stale: last ${latestPrice?.date.toISOString().slice(0, 10) ?? 'never'}`)
  }
  if (!latestHistoric || now - latestHistoric.date.getTime() > FRESHNESS_MS) {
    issues.push(`user_historic stale: last ${latestHistoric?.date.toISOString().slice(0, 10) ?? 'never'}`)
  }
  // Live valuations have a much tighter freshness contract: conversions and
  // wrapped mint/redeem depend on them within minutes, so half an hour of
  // silence means the Jupiter keeper sync is broken.
  const [latestToken] = await db
    .select({ updatedAt: tokens.updatedAt })
    .from(tokens)
    .orderBy(desc(tokens.updatedAt))
    .limit(1)
  if (!latestToken || now - latestToken.updatedAt.getTime() > 30 * 60 * 1000) {
    issues.push(`tokens stale: last ${latestToken?.updatedAt.toISOString() ?? 'never'}`)
  }

  // Jupiter quote probe: a retired swap endpoint used to break every
  // conversion silently (the /swap/v2/build 404). One unauthenticated quote
  // ping is the canary — the monitor sees it before members do.
  try {
    const quote = await fetch(
      'https://api.jup.ag/swap/v2/quote?inputMint=So11111111111111111111111111111111111111112&outputMint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&amount=1000000&slippageBps=50',
      { signal: AbortSignal.timeout(10_000) },
    )
    if (!quote.ok) issues.push(`jupiter quote failed: HTTP ${quote.status}`)
  } catch (error) {
    issues.push(`jupiter quote unreachable: ${error instanceof Error ? error.message : error}`)
  }

  return {
    delegate,
    delegateLamports,
    failedOps: failedOps.length,
    healthy: issues.length === 0,
    issues,
    pendingDeposits,
    staleDeposits,
  }
}

/** Shared-secret gate for the cron endpoints — the signer endpoints use the
 *  wallet signature; these are operator-only automation hooks. */
export function cronAuthorized(header: string | null): boolean {
  const secret = process.env['STRATEGY_DELEGATE_SECRET']
  if (!secret || !header) return false
  const a = Buffer.from(header)
  const b = Buffer.from(secret)
  return a.length === b.length && timingSafeEqual(a, b)
}
