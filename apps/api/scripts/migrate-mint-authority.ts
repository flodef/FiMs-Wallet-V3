// One-shot migration of the FSOL/FLiP mint authorities to the custodial key.
//
//   # inspect what would happen (default — sends nothing):
//   bun scripts/migrate-mint-authority.ts --new-authority <CUSTODIAL_PUBKEY>
//
//   # execute:
//   bun scripts/migrate-mint-authority.ts --new-authority <CUSTODIAL_PUBKEY> \
//     --fsol-keypair ~/.config/fims/fsol-authority.json \
//     --fimsy-keypair ~/.config/fims/fimsy.json \
//     --execute
//
// Keys are read from LOCAL FILES ONLY — they are never printed, transmitted,
// or stored anywhere else. Each authority key pays its own (dust) fees.
//
// Current on-chain state (checked 2026-12-21):
//   FSOL (legacy SPL token) mint+freeze authority: CCLcWAJX6fubUqGyZWz8dyUGEddRj8h4XZZCNSDzMVx4
//   FLiP (Token-2022)         mint authority only: FiMsyZhiBnpEvucssiCDXgiiK3kwUSmRxmr8keV3nJJF
//
// --fsol-keypair / --fimsy-keypair are independent: migrate one mint now and
// the other later by re-running with the other key. Already-migrated
// authorities are skipped. Everything is verified on-chain at the end.
import { readFileSync } from 'node:fs'
import {
  type Address,
  address,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  type Instruction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type TransactionSigner,
} from '@solana/kit'
import {
  AuthorityType as AuthorityTypeLegacy,
  getSetAuthorityInstruction as getSetAuthorityInstructionLegacy,
} from '@solana-program/token'
import {
  AuthorityType as AuthorityType2022,
  getSetAuthorityInstruction as getSetAuthorityInstruction2022,
  TOKEN_2022_PROGRAM_ADDRESS,
} from '@solana-program/token-2022'

const FSOL_MINT = '6hoGUYo5VengrsRtyyvs2y7KPf4mwWdv7V8C7GJg6Uy'
const FLIP_MINT = 'FLiPpMfKenthVe7XHAE41msm5t63R5EwpUi5Swo5qjpN'

const args = process.argv.slice(2)
const arg = (name: string) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const rpcUrl = arg('rpc') ?? 'https://api.mainnet-beta.solana.com'
const execute = args.includes('--execute')
const newAuthorityRaw = arg('new-authority')
const custodialPath = arg('custodial-keypair')
const fsolPath = arg('fsol-keypair')
const fimsyPath = arg('fimsy-keypair')

if (!newAuthorityRaw && !custodialPath) {
  console.error(
    'usage: --new-authority <pubkey> | --custodial-keypair <json> [--fsol-keypair <json>] [--fimsy-keypair <json>] [--rpc <url>] [--execute]',
  )
  process.exit(1)
}

function loadSigner(path: string, label: string): Promise<TransactionSigner> {
  const json = JSON.parse(readFileSync(path, 'utf8')) as number[]
  if (!Array.isArray(json) || json.length !== 64)
    throw new Error(`${label}: expected a 64-byte JSON byte-array keypair`)
  return createKeyPairSignerFromBytes(Uint8Array.from(json)) as Promise<TransactionSigner>
}

// Target authority: explicit pubkey, or derived locally from the custodial file.
const newAuthority: Address = newAuthorityRaw
  ? address(newAuthorityRaw)
  : (
      await createKeyPairSignerFromBytes(
        Uint8Array.from(JSON.parse(readFileSync(custodialPath as string, 'utf8')) as number[]),
      )
    ).address

const rpc = createSolanaRpc(rpcUrl)

interface MintState {
  mintAuthority: string | null
  freezeAuthority: string | null
  program: string
}

// SPL/Token-2022 mint layout is identical up to the freeze authority:
// u32 mintAuthOption | 32 mintAuth | u64 supply | u8 decimals | u8 initialized | u32 freezeOpt | 32 freezeAuth
async function readMintState(mint: string): Promise<MintState> {
  const res = await rpc.getAccountInfo(address(mint), { encoding: 'base64' }).send()
  if (!res.value) throw new Error(`mint ${mint} not found`)
  const bytes = Uint8Array.from(atob(res.value.data[0] as unknown as string), (c) => c.charCodeAt(0))
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const { getBase58Decoder } = await import('@solana/kit')
  const b58 = getBase58Decoder()
  const mintAuth = view.getUint32(0, true) ? b58.decode(bytes.slice(4, 36)) : null
  const freezeAuth = view.getUint32(46, true) ? b58.decode(bytes.slice(50, 82)) : null
  return {
    freezeAuthority: freezeAuth as string | null,
    mintAuthority: mintAuth as string | null,
    program: res.value.owner,
  }
}

async function sendAndConfirm(payer: TransactionSigner, instructions: Instruction[]): Promise<void> {
  const { value: latestBlockhash } = await rpc.getLatestBlockhash().send()
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (tx) => appendTransactionMessageInstructions(instructions, tx),
    (tx) => setTransactionMessageFeePayerSigner(payer, tx),
    (tx) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, tx),
  )
  const signed = await signTransactionMessageWithSigners(message)
  const signature = await rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: 'base64' }).send()
  console.log(`  sig: ${signature}`)
  for (let i = 0; i < 40; i++) {
    const { value } = await rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send()
    const status = value[0]
    if (status?.err) throw new Error(`tx failed on-chain: ${JSON.stringify(status.err)}`)
    if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') return
    await new Promise((resolve) => setTimeout(resolve, 750))
  }
  throw new Error('confirmation timeout')
}

console.log(`target custodial authority: ${newAuthority}`)
console.log(`rpc: ${rpcUrl} | mode: ${execute ? 'EXECUTE' : 'dry-run'}\n`)

interface Migration {
  symbol: string
  mint: string
  program: string
  keypairPath?: string
  label: string
}

for (const m of [
  { keypairPath: fsolPath, label: 'fsol', mint: FSOL_MINT, symbol: 'FSOL' },
  { keypairPath: fimsyPath, label: 'fimsy', mint: FLIP_MINT, symbol: 'FLiP' },
] as Migration[]) {
  const state = await readMintState(m.mint)
  const is2022 = state.program === TOKEN_2022_PROGRAM_ADDRESS
  console.log(
    `${m.symbol}: mint auth ${state.mintAuthority} | freeze auth ${state.freezeAuthority ?? 'none'} | program ${is2022 ? 'Token-2022' : 'legacy SPL'}`,
  )

  const todo: ('mint' | 'freeze')[] = []
  if (state.mintAuthority && state.mintAuthority !== newAuthority) todo.push('mint')
  if (state.freezeAuthority && state.freezeAuthority !== newAuthority) todo.push('freeze')
  if (todo.length === 0) {
    console.log(`  ✓ already migrated — nothing to do\n`)
    continue
  }
  if (!m.keypairPath) {
    console.log(
      `  ⬜ needs ${todo.join(' + ')} transfer — pass --${m.label}-keypair to ${execute ? 'execute' : 'plan'}\n`,
    )
    continue
  }

  const signer = await loadSigner(m.keypairPath, m.label)
  if (signer.address !== state.mintAuthority && signer.address !== state.freezeAuthority) {
    console.log(`  ✗ ${m.label} keypair is ${signer.address} — neither current mint nor freeze authority, wrong key?\n`)
    continue
  }

  const instructions: Instruction[] = []
  for (const kind of todo) {
    // never transfer an authority the provided key does not control
    const current = kind === 'mint' ? state.mintAuthority : state.freezeAuthority
    if (current !== signer.address) {
      console.log(`  ⚠ skipping ${kind}: controlled by ${current}, not the provided key`)
      continue
    }
    instructions.push(
      is2022
        ? getSetAuthorityInstruction2022({
            authorityType: kind === 'mint' ? AuthorityType2022.MintTokens : AuthorityType2022.FreezeAccount,
            newAuthority: address(newAuthority),
            owned: address(m.mint),
            owner: signer,
          })
        : getSetAuthorityInstructionLegacy({
            authorityType: kind === 'mint' ? AuthorityTypeLegacy.MintTokens : AuthorityTypeLegacy.FreezeAccount,
            newAuthority: address(newAuthority),
            owned: address(m.mint),
            owner: signer,
          }),
    )
  }
  if (!instructions.length) continue

  if (!execute) {
    console.log(`  ⬜ would transfer ${todo.join(' + ')} → ${newAuthority} (signer ${signer.address})\n`)
    continue
  }
  console.log(`  transferring ${todo.join(' + ')} …`)
  await sendAndConfirm(signer, instructions)

  const after = await readMintState(m.mint)
  const mintOk = after.mintAuthority === newAuthority
  const freezeOk = !state.freezeAuthority || after.freezeAuthority === newAuthority || !todo.includes('freeze')
  console.log(
    `  verify: mint auth ${after.mintAuthority} ${mintOk ? '✓' : '✗'} | freeze auth ${after.freezeAuthority ?? 'none'} ${freezeOk ? '✓' : '✗'}\n`,
  )
  if (!mintOk) throw new Error(`${m.symbol}: mint authority migration did not land`)
}
