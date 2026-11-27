// cspell:ignore Utxo utxo utxos
import type { Instruction, Signature, TransactionSigner } from '@solana/kit'

export interface PrivacyHistoryRow {
  amount: bigint
  direction: string
  kind: string
  signature: string
}

export interface PrivacySnapshot {
  history: PrivacyHistoryRow[]
  registered: boolean
  solBalance: bigint
}

export interface PrivacyActionResult {
  signature: Signature
  snapshot: PrivacySnapshot
}

type SprModules = {
  client: typeof import('@heliuslabs/spr/client')
  instructions: typeof import('@heliuslabs/spr/instructions')
  interface: typeof import('@heliuslabs/spr/interface')
  root: typeof import('@heliuslabs/spr')
  transaction: typeof import('@heliuslabs/spr/transaction')
  wallet: typeof import('@heliuslabs/spr/wallet')
}

type ShieldedKeypair = ReturnType<SprModules['root']['ShieldedKeypair']['generate']>
type Client = Awaited<ReturnType<SprModules['root']['createSprClient']>>

async function loadSpr(): Promise<SprModules> {
  const [root, client, instructions, interfaceModule, transaction, wallet] = await Promise.all([
    import('@heliuslabs/spr'),
    import('@heliuslabs/spr/client'),
    import('@heliuslabs/spr/instructions'),
    import('@heliuslabs/spr/interface'),
    import('@heliuslabs/spr/transaction'),
    import('@heliuslabs/spr/wallet'),
  ])
  return { client, instructions, interface: interfaceModule, root, transaction, wallet }
}

export async function createPrivacyKeypair(secretKeyJson: string): Promise<ShieldedKeypair> {
  const { root } = await loadSpr()
  const parsed = JSON.parse(secretKeyJson) as unknown
  if (!Array.isArray(parsed) || parsed.length < 32) throw new Error('invalid local account secret')
  const seed = Uint8Array.from(parsed.slice(0, 32))
  try {
    const signing = root.SigningKey.fromEd25519Bytes(seed as never)
    return root.ShieldedKeypair.fromKeypair(signing)
  } finally {
    seed.fill(0)
  }
}

async function createClient() {
  const spr = await loadSpr()
  await spr.root.initializePoseidon()
  const origin = window.location.origin
  const client = await spr.root.createSprClient({
    indexerUrl: `${origin}/api/fims/privacy/devnet/spr/indexer`,
    proofDataSource: 'prover',
    proverTee: spr.client.SignedTeePolicy.forNetwork('devnet'),
    proverUrl: `${origin}/api/fims/privacy/devnet/spr/prover`,
    solanaRpcUrl: `${origin}/api/fims/privacy/devnet/rpc`,
  })
  return { client, spr }
}

function sendAndConfirmFactory(client: Client, feePayer: TransactionSigner) {
  return async (instructions: readonly Instruction[]): Promise<{ signature: Signature; slot: bigint }> => {
    const kit = await import('@solana/kit')
    const sendTransaction = kit.sendTransactionWithoutConfirmingFactory({ rpc: client.solanaRpc })
    const { value: lifetime } = await client.solanaRpc.getLatestBlockhash().send()
    const signed = await kit.signTransactionMessageWithSigners(
      kit.pipe(
        kit.createTransactionMessage({ version: 1 }),
        (message) => kit.setTransactionMessageFeePayerSigner(feePayer, message),
        (message) => kit.setTransactionMessageLifetimeUsingBlockhash(lifetime, message),
        (message) =>
          kit.setTransactionMessageConfig(
            { computeUnitLimit: 450_000, loadedAccountsDataSizeLimit: 64 * 1024 * 1024 },
            message,
          ),
        (message) => kit.appendTransactionMessageInstructions(instructions, message),
      ),
    )
    ;(kit.assertIsTransactionWithBlockhashLifetime as (value: unknown) => void)(signed)
    await sendTransaction(signed, { commitment: 'confirmed' })
    const signature = kit.getSignatureFromTransaction(signed)
    const slot = await client.confirmTransaction(signature)
    return { signature, slot }
  }
}

export async function readPrivacySnapshot(keypair: ShieldedKeypair): Promise<PrivacySnapshot> {
  const { client, spr } = await createClient()
  const signer = keypair.toSolanaSigner()
  const assets = new spr.transaction.AssetRegistry()
  const identity = keypair.shieldedAddress()
  const wallet = new spr.root.Wallet({ identity, registry: assets })
  await spr.root.syncWallet({
    client,
    config: { pageLimit: 50 },
    keys: spr.transaction.LocalShieldedKeys.fromKeypair(keypair),
    wallet,
  })
  const registered = await spr.wallet.isWalletRegistered({ owner: signer.address, rpc: client })
  return {
    history: wallet.privateTransactions().map((tx) => ({
      amount: tx.amount,
      direction: tx.direction,
      kind: tx.kind,
      signature: tx.id.signature,
    })),
    registered,
    solBalance: wallet.balance(spr.root.SOL_MINT)?.amount ?? 0n,
  }
}

export async function registerPrivacyWallet(keypair: ShieldedKeypair): Promise<PrivacyActionResult> {
  const { client, spr } = await createClient()
  const signer = keypair.toSolanaSigner()
  const identity = keypair.shieldedAddress()
  const sendAndConfirm = sendAndConfirmFactory(client, signer)
  const result = await sendAndConfirm([
    await spr.instructions.getRegisterInstructionAsync({
      nullifierPublicKey: identity.nullifierPublicKey,
      owner: signer,
      viewingPublicKey: identity.viewingPublicKey.toBytes(),
    }),
    await spr.instructions.getSetMergeEncryptionInstructionAsync({
      owner: signer,
      scheme: spr.root.MergeEncryptionScheme.PoseidonCtrV1,
    }),
  ])
  return { signature: result.signature, snapshot: await readPrivacySnapshot(keypair) }
}

export async function depositPrivacySol(keypair: ShieldedKeypair, amount: bigint): Promise<PrivacyActionResult> {
  const { client, spr } = await createClient()
  const signer = keypair.toSolanaSigner()
  const identity = keypair.shieldedAddress()
  const instruction = await spr.interface.depositInstruction({
    depositor: signer,
    deposits: [
      {
        amount,
        asset: spr.interface.DepositAsset.sol(),
        recipientOwnerHash: identity.ownerHash(),
        viewTag: identity.confidentialViewTag(),
      },
    ],
    tree: client.tree,
  })
  const result = await sendAndConfirmFactory(client, signer)([instruction])
  return { signature: result.signature, snapshot: await readPrivacySnapshot(keypair) }
}

export async function withdrawPrivacySol(keypair: ShieldedKeypair, amount: bigint): Promise<PrivacyActionResult> {
  const { client, spr } = await createClient()
  const signer = keypair.toSolanaSigner()
  const identity = keypair.shieldedAddress()
  const assets = new spr.transaction.AssetRegistry()
  const wallet = new spr.root.Wallet({ identity, registry: assets })
  await spr.root.syncWallet({
    client,
    config: { pageLimit: 50 },
    keys: spr.transaction.LocalShieldedKeys.fromKeypair(keypair),
    wallet,
  })
  const balance = wallet.balance(spr.root.SOL_MINT)
  const utxo = balance?.utxos.find((candidate) => candidate.amount >= amount)
  if (!utxo) throw new Error('no private SOL balance large enough')
  const transfer = new spr.transaction.ConfidentialTransfer(
    identity,
    [spr.transaction.ProofInputUtxo.fromKeypair(utxo, keypair)],
    signer.address,
  )
  transfer.withdraw(spr.root.SOL_MINT, amount, spr.transaction.WithdrawalTarget.sol({ recipient: signer.address }))
  const proofInputs = transfer.sign(keypair, assets)
  const keys = spr.client.LocalKeys.fromKeypair(keypair, client.proofService)
  const data = await client.proveTransact(proofInputs, keys)
  const instruction = await spr.interface.transactInstruction({
    data,
    inputTree: client.tree,
    outputTree: client.tree,
    ownerSigners: [signer],
    payer: signer,
    withdrawal: spr.interface.TransactWithdrawal.sol({ recipient: signer.address }),
  })
  const result = await sendAndConfirmFactory(client, signer)([instruction])
  return { signature: result.signature, snapshot: await readPrivacySnapshot(keypair) }
}
