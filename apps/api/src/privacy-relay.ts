// cspell:ignore Utxos Merkle
// Devnet-only relay for Solana Privacy Ring traffic. It must stay a raw byte
// pass-through: the SDK encrypts prover calls end-to-end for the Helius TEE,
// and either hex headers (GET) or application/octet-stream bodies (POST) are
// part of that protocol.
import { heliusRpcProxyKey } from './helius.js'

export const PRIVACY_DEVNET_RPC_METHODS = new Set([
  'getAccountInfo',
  'getBalance',
  'getLatestBlockhash',
  'getMinimumBalanceForRentExemption',
  'getMultipleAccounts',
  'getProgramAccounts',
  'getSignatureStatuses',
  'getSlot',
  'sendTransaction',
  'simulateTransaction',
])

export const PRIVACY_INDEXER_METHODS = new Set([
  'getEncryptedUtxosByTags',
  'getMerkleProofs',
  'getNonInclusionProofs',
  'getShieldedTransactionsByNullifiers',
  'getShieldedTransactionsBySignature',
  'getShieldedTransactionsByTags',
  'getUserRecords',
])

const PROVER_KEY = /^[A-Za-z0-9_-]{1,128}$/u
const RPC_BATCH_MAX = 20
const WINDOW_MS = 10 * 60 * 1000
const IP_LIMIT = 180
const GLOBAL_LIMIT = 3000
const RPC_TIMEOUT_MS = 25_000
const PROVER_TIMEOUT_MS = 610_000
const HELIUS_DEVNET = 'https://devnet.helius-rpc.com/'
const SPR_PATH = 'v1/spr'

interface Bucket {
  count: number
  windowStart: number
}

const buckets = new Map<string, Bucket>()

export function consumePrivacyRelayQuota(ip: string): boolean {
  const windowStart = Math.floor(Date.now() / WINDOW_MS) * WINDOW_MS
  const bump = (key: string) => {
    const bucket = buckets.get(key)
    if (!bucket || bucket.windowStart !== windowStart) {
      buckets.set(key, { count: 1, windowStart })
      return 1
    }
    bucket.count += 1
    return bucket.count
  }
  if (buckets.size > 10_000) {
    for (const [key, bucket] of buckets) if (bucket.windowStart !== windowStart) buckets.delete(key)
  }
  return bump(`privacy:ip:${ip}`) <= IP_LIMIT && bump('privacy:global') <= GLOBAL_LIMIT
}

export interface PrivacyRelayRoute {
  method: 'GET' | 'POST'
  upstreamPath: string
  upstreamUrl: string
  validateJsonRpc: boolean
  timeoutMs: number
}

const jsonRpcCallsValid = (bytes: Uint8Array, methods: Set<string>): boolean => {
  try {
    const payload = JSON.parse(new TextDecoder().decode(bytes)) as unknown
    const calls = Array.isArray(payload) ? payload : [payload]
    return (
      calls.length > 0 &&
      calls.length <= RPC_BATCH_MAX &&
      calls.every(
        (call) =>
          typeof call === 'object' &&
          call !== null &&
          (call as { jsonrpc?: unknown }).jsonrpc === '2.0' &&
          typeof (call as { method?: unknown }).method === 'string' &&
          methods.has((call as { method: string }).method),
      )
    )
  } catch {
    return false
  }
}

const withApiKey = (base: string, path: string, search: string, env: Record<string, string | undefined>): string => {
  const url = new URL(path, base)
  const incoming = new URLSearchParams(search)
  for (const [key, value] of incoming) {
    if (key.toLowerCase() !== 'api-key') url.searchParams.append(key, value)
  }
  url.searchParams.set('api-key', heliusRpcProxyKey(env))
  return url.toString()
}

export function privacyRelayRoute(
  pathname: string,
  search: string,
  env: Record<string, string | undefined> = process.env,
): PrivacyRelayRoute | null {
  const prefix = '/api/fims/privacy/devnet'
  if (!pathname.startsWith(`${prefix}/`)) return null
  const rest = pathname.slice(prefix.length + 1)
  const keyless = (path: string) => withApiKey(HELIUS_DEVNET, path, search, env)

  if (rest === 'rpc') {
    return {
      method: 'POST',
      timeoutMs: RPC_TIMEOUT_MS,
      upstreamPath: '',
      upstreamUrl: keyless(''),
      validateJsonRpc: true,
    }
  }

  if (rest.startsWith('spr/indexer/')) {
    const method = decodeURIComponent(rest.slice('spr/indexer/'.length))
    if (!PRIVACY_INDEXER_METHODS.has(method) || method.includes('/')) return null
    return {
      method: 'POST',
      timeoutMs: RPC_TIMEOUT_MS,
      upstreamPath: `${SPR_PATH}/${method}`,
      upstreamUrl: keyless(`${SPR_PATH}/${method}`),
      validateJsonRpc: true,
    }
  }

  if (rest.startsWith('spr/prover/')) {
    const proverPath = decodeURIComponent(rest.slice('spr/prover/'.length))
    const parts = proverPath.split('/')
    const valid =
      parts.length === 1 && ['attestation', 'health', 'proving-keys'].includes(parts[0] ?? '')
        ? 'GET'
        : parts.length === 2 && parts[0] === 'prove' && PROVER_KEY.test(parts[1] ?? '')
          ? 'POST'
          : parts.length === 3 && parts[0] === 'prove' && PROVER_KEY.test(parts[1] ?? '') && parts[2] === 'indexed'
            ? 'POST'
            : parts.length === 3 && parts[0] === 'prove' && PROVER_KEY.test(parts[1] ?? '') && parts[2] === 'status'
              ? 'GET'
              : null
    if (!valid) return null
    return {
      method: valid,
      timeoutMs: PROVER_TIMEOUT_MS,
      upstreamPath: `${SPR_PATH}/${proverPath}`,
      upstreamUrl: keyless(`${SPR_PATH}/${proverPath}`),
      validateJsonRpc: false,
    }
  }

  return null
}

export function privacyRelayBodyValid(route: PrivacyRelayRoute, body: Uint8Array): boolean {
  if (!route.validateJsonRpc) return true
  return jsonRpcCallsValid(body, route.upstreamPath === '' ? PRIVACY_DEVNET_RPC_METHODS : PRIVACY_INDEXER_METHODS)
}

const FORWARD_HEADERS = ['content-type', 'spr-tee', 'spr-tee-enc', 'spr-tee-ciphertext', 'x-async', 'x-sync']

const RETURN_HEADERS = ['content-type', 'retry-after', 'spr-tee', 'spr-tee-enc', 'spr-tee-ciphertext']

export function privacyRelayHeaders(incoming: Headers): Headers {
  const headers = new Headers()
  for (const name of FORWARD_HEADERS) {
    const value = incoming.get(name)
    if (value !== null) headers.set(name, value)
  }
  if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  return headers
}

export async function relayPrivacyRequest(
  route: PrivacyRelayRoute,
  request: Request,
  body: Uint8Array,
  fetchImplementation: typeof fetch = fetch,
): Promise<Response> {
  const upstream = await fetchImplementation(route.upstreamUrl, {
    ...(route.method === 'GET' ? {} : { body: body as unknown as BodyInit }),
    headers: privacyRelayHeaders(request.headers),
    method: route.method,
    redirect: 'error',
    signal: AbortSignal.timeout(route.timeoutMs),
  })
  const headers = new Headers()
  for (const name of RETURN_HEADERS) {
    const value = upstream.headers.get(name)
    if (value !== null) headers.set(name, value)
  }
  return new Response(upstream.body, { headers, status: upstream.status })
}
