// Generate a fresh custodial keypair and write it locally — never display or
// transmit the secret key anywhere.
//
//   bun scripts/generate-custodial-key.ts
//
// Writes ~/.config/fims/custodial.json (mode 0600, solana-keygen JSON byte
// array format — the same format create-fims-mints.ts and the worker expect)
// and prints ONLY the public address. The secret never leaves the file.
//
// Refuse to overwrite an existing file: losing access to the current key is
// worse than the minor inconvenience of moving the file aside manually.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createKeyPairSignerFromBytes, createKeyPairSignerFromPrivateKeyBytes, generateKeyPair } from '@solana/kit'

const dir = join(homedir(), '.config', 'fims')
const path = join(dir, 'custodial.json')

if (existsSync(path)) {
  console.error(`refusing to overwrite existing ${path} — move it aside manually if you really want a new key`)
  process.exit(1)
}

const cryptoKeyPair = await generateKeyPair(true)
// solana-keygen JSON format: 64 bytes = 32-byte seed + 32-byte public key.
// Deriving via the signer keeps a single source of truth for the encoding.
const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', cryptoKeyPair.privateKey))
const seed = pkcs8.slice(-32)
const signer = await createKeyPairSignerFromPrivateKeyBytes(seed)
// Rebuild the 64-byte secret key: seed + public key bytes.
const publicKeyBytes = new Uint8Array(await crypto.subtle.exportKey('raw', cryptoKeyPair.publicKey))
const secretKey = new Uint8Array(64)
secretKey.set(seed, 0)
secretKey.set(publicKeyBytes, 32)

// Sanity: the 64-byte form must derive the same address before anything hits disk.
const check = await createKeyPairSignerFromBytes(secretKey)
if (check.address !== signer.address) throw new Error('internal: key encoding mismatch')

mkdirSync(dir, { mode: 0o700, recursive: true })
writeFileSync(path, JSON.stringify([...secretKey]), { mode: 0o600 })

console.log(`custodial public address: ${signer.address}`)
console.log(`written to ${path} (mode 0600)`)
console.log('')
console.log('Next steps:')
console.log(
  '  1. vercel env add CUSTODIAL_KEYPAIR  — paste the FILE CONTENT when prompted (in your own terminal, never in a chat)',
)
console.log(
  '  2. bun scripts/create-fims-mints.ts --keypair ~/.config/fims/custodial.json --rpc https://api.mainnet-beta.solana.com  (if the FUSD mint does not exist yet)',
)
console.log('  3. bun scripts/migrate-mint-authority.ts — transfer FSOL/FLiP mint authorities to this address')
