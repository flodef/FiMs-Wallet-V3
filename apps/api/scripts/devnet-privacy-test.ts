// cspell:ignore Utxo utxo utxos
/* Live devnet smoke for the Helius SPR proof of concept. Reads the throwaway
 * keypair and HELIUS_API_KEY locally; neither value is ever printed. */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import {
  type Bytes32,
  createSprClient,
  initializePoseidon,
  MergeEncryptionScheme,
  ShieldedKeypair,
  SigningKey,
  SOL_MINT,
  syncWallet,
  Wallet,
} from '@heliuslabs/spr'
import { atSlot, LocalKeys, SignedTeePolicy } from '@heliuslabs/spr/client'
import { getRegisterInstructionAsync, getSetMergeEncryptionInstructionAsync } from '@heliuslabs/spr/instructions'
import { DepositAsset, depositInstruction, TransactWithdrawal, transactInstruction } from '@heliuslabs/spr/interface'
import {
  AssetRegistry,
  ConfidentialTransfer,
  decryptToBalances,
  LocalShieldedKeys,
  ProofInputUtxo,
  WithdrawalTarget,
} from '@heliuslabs/spr/transaction'
import { isWalletRegistered } from '@heliuslabs/spr/wallet'
import {
  appendTransactionMessageInstructions,
  assertIsTransactionWithBlockhashLifetime,
  createTransactionMessage,
  getSignatureFromTransaction,
  type Instruction,
  pipe,
  type Signature,
  sendTransactionWithoutConfirmingFactory,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type TransactionSigner,
} from '@solana/kit'

const WALLET_PATH = `${homedir()}/.config/fims/devnet-test-wallet.json`
const DEPOSIT_AMOUNT = 10_000_000n // 0.01 SOL

async function loadEnv(): Promise<void> {
  try {
    const text = await readFile(new URL('../.env', import.meta.url), 'utf8')
    for (const line of text.split(/\r?\n/u)) {
      const match = /^([A-Z0-9_]+)=(.*)$/u.exec(line.trim())
      if (!match || process.env[match[1] ?? ''] !== undefined) continue
      process.env[match[1] ?? ''] = (match[2] ?? '').replace(/^['"]|['"]$/gu, '')
    }
  } catch {
    // A real environment variable is enough.
  }
}

async function cliKeypair(): Promise<SigningKey> {
  const secret = JSON.parse(await readFile(WALLET_PATH, 'utf8')) as unknown
  const bytes = Array.isArray(secret) ? secret : (secret as { seed?: unknown }).seed
  if (!Array.isArray(bytes) || bytes.length < 32) throw new Error('invalid devnet keypair file')
  const seed = Uint8Array.from(bytes.slice(0, 32)) as Bytes32
  try {
    return SigningKey.fromEd25519Bytes(seed)
  } finally {
    seed.fill(0)
  }
}

type Client = Awaited<ReturnType<typeof createSprClient>>

function sendAndConfirmFactory(client: Client, feePayer: TransactionSigner) {
  const sendTransaction = sendTransactionWithoutConfirmingFactory({ rpc: client.solanaRpc })
  return async (instructions: readonly Instruction[]): Promise<{ signature: Signature; slot: bigint }> => {
    const { value: lifetime } = await client.solanaRpc.getLatestBlockhash().send()
    const signed = await signTransactionMessageWithSigners(
      pipe(
        createTransactionMessage({ version: 1 }),
        (message) => setTransactionMessageFeePayerSigner(feePayer, message),
        (message) => setTransactionMessageLifetimeUsingBlockhash(lifetime, message),
        (message) =>
          setTransactionMessageConfig(
            { computeUnitLimit: 450_000, loadedAccountsDataSizeLimit: 64 * 1024 * 1024 },
            message,
          ),
        (message) => appendTransactionMessageInstructions(instructions, message),
      ),
    )
    assertIsTransactionWithBlockhashLifetime(signed)
    await sendTransaction(signed, { commitment: 'confirmed' })
    const signature = getSignatureFromTransaction(signed)
    const slot = await client.confirmTransaction(signature)
    return { signature, slot }
  }
}

async function main() {
  await loadEnv()
  const apiKey = process.env['HELIUS_API_KEY']?.split(',')[0]?.trim()
  if (!apiKey) throw new Error('HELIUS_API_KEY missing')
  await initializePoseidon()
  const client = await createSprClient({
    proofDataSource: 'prover',
    proverTee: SignedTeePolicy.forNetwork('devnet'),
    solanaRpcUrl: `https://devnet.helius-rpc.com/?api-key=${encodeURIComponent(apiKey)}`,
  })
  const sender = ShieldedKeypair.fromKeypair(await cliKeypair())
  const signer = sender.toSolanaSigner()
  const sendAndConfirm = sendAndConfirmFactory(client, signer)
  const assets = new AssetRegistry()
  const senderAddress = sender.shieldedAddress()

  const publicBefore = await client.getBalance(signer.address)
  if (publicBefore < DEPOSIT_AMOUNT + 2_000_000n) throw new Error(`insufficient devnet SOL: ${publicBefore}`)

  let registered = await isWalletRegistered({ owner: signer.address, rpc: client })
  if (!registered) {
    const registration = await sendAndConfirm([
      await getRegisterInstructionAsync({
        nullifierPublicKey: senderAddress.nullifierPublicKey,
        owner: signer,
        viewingPublicKey: senderAddress.viewingPublicKey.toBytes(),
      }),
      await getSetMergeEncryptionInstructionAsync({ owner: signer, scheme: MergeEncryptionScheme.PoseidonCtrV1 }),
    ])
    console.log(`registered tx=${registration.signature}`)
    registered = await isWalletRegistered({ owner: signer.address, rpc: client })
  }
  if (!registered) throw new Error('private wallet registration did not confirm')

  const depositIx = await depositInstruction({
    depositor: signer,
    deposits: [
      {
        amount: DEPOSIT_AMOUNT,
        asset: DepositAsset.sol(),
        recipientOwnerHash: senderAddress.ownerHash(),
        viewTag: senderAddress.confidentialViewTag(),
      },
    ],
    tree: client.tree,
  })
  const depositTx = await sendAndConfirm([depositIx])
  console.log(`deposit tx=${depositTx.signature}`)

  const depositResponse = await client.getShieldedTransactionsBySignature(depositTx.signature, atSlot(depositTx.slot))
  const depositBalances = await decryptToBalances({
    keypair: sender,
    registry: assets,
    transactions: depositResponse.transactions.map(({ transaction }) => transaction),
  })
  const depositBalance = depositBalances.balance(SOL_MINT)
  console.log(`private balance after deposit=${depositBalance.amount}`)
  if (depositBalance.amount !== DEPOSIT_AMOUNT || depositBalance.utxos.length !== 1) {
    throw new Error('deposit balance mismatch')
  }

  const withdrawal = new ConfidentialTransfer(
    senderAddress,
    [
      ProofInputUtxo.fromKeypair(
        depositBalance.utxos[0] ??
          (() => {
            throw new Error('missing deposit utxo')
          })(),
        sender,
      ),
    ],
    signer.address,
  )
  withdrawal.withdraw(SOL_MINT, DEPOSIT_AMOUNT, WithdrawalTarget.sol({ recipient: signer.address }))
  const proofInputs = withdrawal.sign(sender, assets)
  const senderKeys = LocalKeys.fromKeypair(sender, client.proofService)
  const withdrawalData = await client.proveTransact(proofInputs, senderKeys)
  const withdrawalIx = await transactInstruction({
    data: withdrawalData,
    inputTree: client.tree,
    outputTree: client.tree,
    ownerSigners: [signer],
    payer: signer,
    withdrawal: TransactWithdrawal.sol({ recipient: signer.address }),
  })
  const withdrawTx = await sendAndConfirm([withdrawalIx])
  console.log(`withdraw tx=${withdrawTx.signature}`)

  const wallet = new Wallet({ identity: senderAddress, registry: assets })
  await syncWallet({ client, config: { pageLimit: 50 }, keys: LocalShieldedKeys.fromKeypair(sender), wallet })
  const privateAfter = wallet.balance(SOL_MINT)
  const publicAfter = await client.getBalance(signer.address)
  const history = wallet
    .privateTransactions()
    .slice(0, 10)
    .map((tx) => `${tx.kind}:${tx.direction}:${tx.amount}:${tx.id.signature}`)
  console.log(`private balance after withdraw=${privateAfter?.amount ?? 0n}`)
  console.log(`public balance before=${publicBefore} after=${publicAfter}`)
  console.log(`history entries=${history.length}`)
  for (const row of history) console.log(`history ${row}`)
}

await main()
