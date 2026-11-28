// cspell:ignore Utxo utxo utxos
/* Live devnet smoke for the Helius SPR proof of concept. Reads the throwaway
 * keypair and HELIUS_API_KEY locally; neither value is ever printed. */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import {
  type Bytes32,
  buildDepositTransaction,
  buildTransferTransaction,
  buildWithdrawalTransaction,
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
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  assertIsSendableTransaction,
  assertIsTransactionWithBlockhashLifetime,
  createTransactionMessage,
  generateKeyPairSigner,
  getSignatureFromTransaction,
  type Instruction,
  pipe,
  type Signature,
  sendTransactionWithoutConfirmingFactory,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  signTransactionWithSigners,
  type TransactionSigner,
} from '@solana/kit'

import { getCreateAccountInstruction } from '@solana-program/system'
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenInstructionAsync,
  getInitializeMint2Instruction,
  getMintSize,
  getMintToInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token'
import {
  findAssociatedTokenPda as findAssociatedToken2022Pda,
  getCreateAssociatedTokenInstructionAsync as getCreateAssociatedToken2022InstructionAsync,
  getInitializeMint2Instruction as getInitializeMint2022Instruction,
  getMintSize as getMint2022Size,
  getMintToInstruction as getMintTo2022Instruction,
  TOKEN_2022_PROGRAM_ADDRESS,
} from '@solana-program/token-2022'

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

async function sendCompiledTransaction(client: Client, signer: TransactionSigner, transaction: unknown) {
  const sendTransaction = sendTransactionWithoutConfirmingFactory({ rpc: client.solanaRpc })
  const signed = await signTransactionWithSigners([signer as never], transaction as never)
  assertIsSendableTransaction(signed)
  await sendTransaction(signed, { commitment: 'confirmed' })
  const signature = getSignatureFromTransaction(signed)
  const slot = await client.confirmTransaction(signature)
  return { signature, slot }
}

function transferLamportsInstruction(from: string, to: string, lamports: bigint): Instruction {
  const data = new Uint8Array(12)
  data[0] = 2
  new DataView(data.buffer).setBigUint64(4, lamports, true)
  return {
    accounts: [
      { address: from as never, role: AccountRole.WRITABLE_SIGNER },
      { address: to as never, role: AccountRole.WRITABLE },
    ],
    data,
    programAddress: address('11111111111111111111111111111111'),
  }
}

async function syncedWallet(client: Client, keypair: ShieldedKeypair) {
  const registry = new AssetRegistry()
  const wallet = new Wallet({ identity: keypair.shieldedAddress(), registry })
  await syncWallet({ client, config: { pageLimit: 50 }, keys: LocalShieldedKeys.fromKeypair(keypair), wallet })
  return { registry, wallet }
}

async function privateTransfer(
  client: Client,
  sender: ShieldedKeypair,
  recipient: string,
  amount: bigint,
  mode: 'private' | 'public',
  asset: string = SOL_MINT,
  splTokenProgram?: string,
) {
  const signer = sender.toSolanaSigner()
  const { wallet } = await syncedWallet(client, sender)
  const keys = LocalKeys.fromKeypair(sender, client.proofService)
  try {
    const input = {
      amount,
      asset: asset as never,
      client,
      feePayer: signer.address,
      keys,
      recipient: recipient as never,
      wallet,
    }
    const transaction =
      mode === 'private'
        ? await buildTransferTransaction(input)
        : await buildWithdrawalTransaction({
            ...input,
            ...(splTokenProgram === undefined ? {} : { splTokenProgram: splTokenProgram as never }),
          })
    return await sendCompiledTransaction(client, signer, transaction)
  } finally {
    keys.destroy()
  }
}

async function main() {
  await loadEnv()
  const relayIndex = process.argv.indexOf('--relay')
  const relayBase = relayIndex >= 0 ? process.argv[relayIndex + 1]?.replace(/\/$/u, '') : undefined
  const apiKey = process.env['HELIUS_API_KEY']?.split(',')[0]?.trim()
  if (!relayBase && !apiKey) throw new Error('HELIUS_API_KEY missing')
  await initializePoseidon()
  const client = await createSprClient({
    proofDataSource: 'prover',
    proverTee: SignedTeePolicy.forNetwork('devnet'),
    solanaRpcUrl: relayBase
      ? `${relayBase}/api/fims/privacy/devnet/rpc`
      : `https://devnet.helius-rpc.com/?api-key=${encodeURIComponent(apiKey ?? '')}`,
    ...(relayBase
      ? {
          indexerUrl: `${relayBase}/api/fims/privacy/devnet/spr/indexer`,
          proverUrl: `${relayBase}/api/fims/privacy/devnet/spr/prover`,
        }
      : {}),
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

  // Third-party transfers. Devnet public sends apply no carve/fee, so these
  // are single-output transfers and do not need several withdrawal slots.
  const transferDepositTx = await sendCompiledTransaction(
    client,
    signer,
    await buildDepositTransaction({
      amount: 5_000_000n,
      asset: SOL_MINT,
      client,
      feePayer: signer.address,
      recipient: senderAddress,
    }),
  )
  console.log(`transfer-funding deposit tx=${transferDepositTx.signature}`)

  const unregisteredRecipient = ShieldedKeypair.generate()
  const unregisteredAddress = unregisteredRecipient.toSolanaSigner().address
  const publicTransfer = await privateTransfer(client, sender, unregisteredAddress, 1_000_000n, 'public')
  console.log(`unregistered recipient public-withdrawal tx=${publicTransfer.signature}`)

  const registeredRecipient = ShieldedKeypair.generate()
  const recipientSigner = registeredRecipient.toSolanaSigner()
  await sendAndConfirm([transferLamportsInstruction(signer.address, recipientSigner.address, 2_000_000n)])
  const recipientAddress = registeredRecipient.shieldedAddress()
  const recipientRegistration = await sendAndConfirmFactory(
    client,
    recipientSigner,
  )([
    await getRegisterInstructionAsync({
      nullifierPublicKey: recipientAddress.nullifierPublicKey,
      owner: recipientSigner,
      viewingPublicKey: recipientAddress.viewingPublicKey.toBytes(),
    }),
    await getSetMergeEncryptionInstructionAsync({
      owner: recipientSigner,
      scheme: MergeEncryptionScheme.PoseidonCtrV1,
    }),
  ])
  console.log(`recipient registered tx=${recipientRegistration.signature}`)
  const privateTransferResult = await privateTransfer(client, sender, recipientSigner.address, 1_000_000n, 'private')
  console.log(`registered recipient private-transfer tx=${privateTransferResult.signature}`)

  // SPL smoke: create a throwaway devnet mint and ATA, then deposit part of it.
  const mint = await generateKeyPairSigner()
  const mintRent = await client.solanaRpc.getMinimumBalanceForRentExemption(BigInt(getMintSize())).send()
  const [ata] = await findAssociatedTokenPda({
    mint: mint.address,
    owner: signer.address,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  })
  const splSetup = await sendAndConfirm([
    getCreateAccountInstruction({
      lamports: mintRent,
      newAccount: mint,
      payer: signer,
      programAddress: TOKEN_PROGRAM_ADDRESS,
      space: getMintSize(),
    }),
    getInitializeMint2Instruction({
      decimals: 0,
      freezeAuthority: null,
      mint: mint.address,
      mintAuthority: signer.address,
    }),
    await getCreateAssociatedTokenInstructionAsync({ mint: mint.address, owner: signer.address, payer: signer }),
    getMintToInstruction({ amount: 1_000n, mint: mint.address, mintAuthority: signer, token: ata }),
  ])
  console.log(`spl mint setup tx=${splSetup.signature} mint=${mint.address}`)
  const splDepositTx = await sendCompiledTransaction(
    client,
    signer,
    await buildDepositTransaction({
      amount: 100n,
      asset: mint.address,
      client,
      feePayer: signer.address,
      recipient: senderAddress,
      splTokenProgram: TOKEN_PROGRAM_ADDRESS,
    }),
  )
  console.log(`spl deposit tx=${splDepositTx.signature}`)
  const splTransfer = await privateTransfer(client, sender, recipientSigner.address, 10n, 'private', mint.address)
  console.log(`spl private-transfer tx=${splTransfer.signature}`)

  // Token-2022 uses the same base mint layout but a different owner program;
  // this exercises the mint-owner resolution instead of a hardcoded program.
  const mint2022 = await generateKeyPairSigner()
  const mint2022Rent = await client.solanaRpc.getMinimumBalanceForRentExemption(BigInt(getMint2022Size())).send()
  const [ata2022] = await findAssociatedToken2022Pda({
    mint: mint2022.address,
    owner: signer.address,
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
  })
  const token2022Setup = await sendAndConfirm([
    getCreateAccountInstruction({
      lamports: mint2022Rent,
      newAccount: mint2022,
      payer: signer,
      programAddress: TOKEN_2022_PROGRAM_ADDRESS,
      space: getMint2022Size(),
    }),
    getInitializeMint2022Instruction({
      decimals: 0,
      freezeAuthority: null,
      mint: mint2022.address,
      mintAuthority: signer.address,
    }),
    await getCreateAssociatedToken2022InstructionAsync({
      mint: mint2022.address,
      owner: signer.address,
      payer: signer,
      tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
    }),
    getMintTo2022Instruction({ amount: 1_000n, mint: mint2022.address, mintAuthority: signer, token: ata2022 }),
  ])
  console.log(`token-2022 mint setup tx=${token2022Setup.signature} mint=${mint2022.address}`)
  const token2022DepositTx = await sendCompiledTransaction(
    client,
    signer,
    await buildDepositTransaction({
      amount: 100n,
      asset: mint2022.address,
      client,
      feePayer: signer.address,
      recipient: senderAddress,
      splTokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
    }),
  )
  console.log(`token-2022 deposit tx=${token2022DepositTx.signature}`)
  const token2022Transfer = await privateTransfer(
    client,
    sender,
    recipientSigner.address,
    10n,
    'private',
    mint2022.address,
  )
  console.log(`token-2022 private-transfer tx=${token2022Transfer.signature}`)
  const token2022Withdraw = await privateTransfer(
    client,
    sender,
    signer.address,
    5n,
    'public',
    mint2022.address,
    TOKEN_2022_PROGRAM_ADDRESS,
  )
  console.log(`token-2022 withdrawal tx=${token2022Withdraw.signature}`)
}

await main()
