import { getBase64Decoder, type MessagePartialSigner } from '@solana/kit'
import { sameBytes, signContentBytes } from './sign-content.ts'

// ---------------------------------------------------------------------------
// Bearer sessions — one signature per 24h instead of one per request.
// The message text is rebuilt byte-identically by the server (only the four
// fields below travel over the wire). Shared by every API client (member and
// chain reads) so a single wallet prompt covers all of them.
// ---------------------------------------------------------------------------
export function fimsSessionMessage(host: string, address: string, nonce: string, issuedAt: string): string {
  // v2 is deliberately NOT a SIWS-shaped message: some wallets parse,
  // validate or reformat SIWS before signing, which makes the signed bytes
  // differ from the canonical challenge. Plain ASCII keeps the wallet from
  // interpreting it as anything but opaque text.
  return (
    'fims-wallet-v3 sign-in\n' +
    `host: ${host}\n` +
    `address: ${address}\n` +
    `nonce: ${nonce}\n` +
    `issued-at: ${issuedAt}\n` +
    'Signs you in to the FiMs API for 24 hours. This does not authorize transactions.'
  )
}

export class SessionAuthError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'SessionAuthError'
    this.status = status
  }
}

// Two layers: `sessionCache` deduplicates token resolution (stored or minted)
// and IS dropped on invalidation; `mintCache` deduplicates the actual signing
// round-trip and survives it — otherwise N concurrent 401s on an expired
// stored token would each start their own mint and stack N signature prompts.
const sessionCache = new Map<string, Promise<string>>()
const mintCache = new Map<string, Promise<string>>()
// Generation counter per session key: revoke bumps it, an in-flight mint
// compares before persisting — a token minted across a revoke dies unused.
const mintEpoch = new Map<string, number>()

export interface FimsSessionFailure {
  address: string
  reason: string
  status: number
}

const SESSION_FAILURE_WINDOW_MS = 10 * 60 * 1000
const failureCache = new Map<string, { failure: FimsSessionFailure; until: number }>()
const failureListeners = new Set<(failure: FimsSessionFailure) => void>()

export function onFimsSessionFailure(listener: (failure: FimsSessionFailure) => void): () => void {
  failureListeners.add(listener)
  return () => failureListeners.delete(listener)
}

export function getFimsSessionFailure(apiEndpoint: string, address: string): FimsSessionFailure | null {
  const key = `${apiEndpoint}|${address}`
  const entry = failureCache.get(key)
  if (!entry) return null
  if (entry.until <= Date.now()) {
    failureCache.delete(key)
    return null
  }
  return entry.failure
}

const recordSessionFailure = (key: string, address: string, error: unknown): void => {
  // A mint spanning an explicit revoke is SUPPOSED to die unused — that is
  // local session hygiene, not a wallet/server failure worth breaking on.
  if (error instanceof SessionAuthError && error.message === 'session revoked') return
  const failure: FimsSessionFailure = {
    address,
    reason: error instanceof Error ? error.message : String(error),
    status: error instanceof SessionAuthError ? error.status : 0,
  }
  failureCache.set(key, { failure, until: Date.now() + SESSION_FAILURE_WINDOW_MS })
  for (const listener of failureListeners) {
    try {
      listener(failure)
    } catch {
      // UI observers must never change the authentication outcome.
    }
  }
}

// Explicit user retry: clear the breaker AND the rejected/stale local token
// state. Callers then invalidate their queries so exactly one new prompt is
// issued by the next signed read.
export function fimsRetrySession(apiEndpoint: string, address: string): void {
  const key = `${apiEndpoint}|${address}`
  failureCache.delete(key)
  mintCache.delete(key)
  fimsDropSession(apiEndpoint, address)
}

// Synchronous read of the persisted bearer token — no signer, no prompt, no
// mint. Read-path queries use ONLY this: a data fetch must never trigger an
// interactive wallet operation, because a pending signature popup wedges the
// query forever (infinite skeleton) and an unsolicited popup trains the user
// to click blind. Expired-looking tokens are still returned: the server
// sliding-renews them, and a real 401 drops the token at the caller.
export function fimsStoredSessionToken(apiEndpoint: string, address: string): string | null {
  try {
    const stored = JSON.parse(localStorage.getItem(`fims.session|${apiEndpoint}|${address}`) ?? 'null') as null | {
      expiresAt: string
      token: string
    }
    return stored?.token ?? null
  } catch {
    return null
  }
}

// Address-based drop for the read path (no signer object at hand there).
export function fimsDropStoredSession(apiEndpoint: string, address: string): void {
  fimsDropSession(apiEndpoint, address)
}

export async function fimsSessionToken(apiEndpoint: string, signer: MessagePartialSigner): Promise<string> {
  const key = `${apiEndpoint}|${signer.address}`
  const blocked = getFimsSessionFailure(apiEndpoint, signer.address)
  if (blocked) throw new SessionAuthError(blocked.status || 401, blocked.reason)
  const existing = sessionCache.get(key)
  if (existing) return existing
  const promise = (async () => {
    const storedKey = `fims.session|${key}`
    try {
      const stored = JSON.parse(localStorage.getItem(storedKey) ?? 'null') as null | {
        expiresAt: string
        token: string
      }
      // Reuse a stored token until the server actually rejects it: the API
      // applies sliding renewal server-side, so the stored expiresAt is stale
      // and gating on it would force a fresh signature ~23h after mint anyway.
      // Expired/unknown tokens get a transparent re-sign on the 401 retry.
      if (stored?.token) return stored.token
    } catch {
      // corrupted or unavailable storage — mint a fresh session
    }
    let minting = mintCache.get(key)
    if (!minting) {
      minting = mintSession(apiEndpoint, signer, storedKey, key)
        .then((token) => {
          failureCache.delete(key)
          return token
        })
        .catch((error) => {
          recordSessionFailure(key, signer.address, error)
          throw error
        })
        .finally(() => {
          // Compare-and-delete: an older mint's finally must not evict the
          // NEWER mint that a revoke/retry stored in the meantime.
          if (mintCache.get(key) === minting) mintCache.delete(key)
        })
      mintCache.set(key, minting)
    }
    return minting
  })().finally(() => {
    if (sessionCache.get(key) === promise) sessionCache.delete(key)
  })
  sessionCache.set(key, promise)
  return promise
}

const responseErrorReason = async (res: Response): Promise<string> => {
  const text = await res.text()
  try {
    const parsed = JSON.parse(text) as { message?: unknown; reason?: unknown }
    if (typeof parsed.reason === 'string') return parsed.reason
    if (typeof parsed.message === 'string') return parsed.message
  } catch {
    // plain-text or empty error body
  }
  return text.slice(0, 200)
}

async function mintSession(
  apiEndpoint: string,
  signer: MessagePartialSigner,
  storedKey: string,
  key: string,
): Promise<string> {
  const epoch = mintEpoch.get(key) ?? 0
  const host = new URL(apiEndpoint).host
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  const issuedAt = new Date().toISOString()
  const content = new TextEncoder().encode(fimsSessionMessage(host, signer.address, nonce, issuedAt))
  const { signature, signedMessage } = await signContentBytes(signer, content)
  const res = await fetch(`${apiEndpoint.replace(/\/+$/, '')}/fims/session`, {
    body: JSON.stringify({
      address: signer.address,
      issuedAt,
      nonce,
      signature: getBase64Decoder().decode(signature),
      signedMessage: sameBytes(signedMessage, content) ? undefined : getBase64Decoder().decode(signedMessage),
    }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  })
  if (!res.ok) {
    throw new SessionAuthError(res.status, await responseErrorReason(res))
  }
  const { expiresAt, token } = (await res.json()) as { expiresAt: string; token: string }
  if ((mintEpoch.get(key) ?? 0) !== epoch) {
    // The session was revoked while this mint was in flight — kill the fresh
    // token server-side instead of persisting a bearer nobody wanted.
    try {
      await fetch(`${apiEndpoint.replace(/\/+$/, '')}/fims/session`, {
        headers: { authorization: `Bearer ${token}` },
        method: 'DELETE',
      })
    } catch {
      // offline — the orphan token dies with its TTL anyway
    }
    throw new SessionAuthError(401, 'session revoked')
  }
  try {
    localStorage.setItem(storedKey, JSON.stringify({ expiresAt, token }))
  } catch {
    // storage unavailable — the in-memory cache still covers this page
  }
  return token
}

export function fimsInvalidateSession(apiEndpoint: string, signer: MessagePartialSigner): void {
  fimsDropSession(apiEndpoint, signer.address)
}

function fimsDropSession(apiEndpoint: string, address: string): void {
  const key = `${apiEndpoint}|${address}`
  sessionCache.delete(key)
  try {
    localStorage.removeItem(`fims.session|${key}`)
  } catch {
    // storage unavailable
  }
}

// Explicit disconnect/reset path: revoke the bearer token server-side (best
// effort — a dead API must not block the local unlink), then drop it locally.
export async function fimsRevokeSession(apiEndpoint: string, address: string): Promise<void> {
  // An in-flight mint could resolve AFTER the drop and write a fresh token —
  // bump the epoch so its persist step self-revokes, and stop deduplicating
  // it (401 invalidation keeps mintCache: that is what shares the re-sign).
  const key = `${apiEndpoint}|${address}`
  failureCache.delete(key)
  mintEpoch.set(key, (mintEpoch.get(key) ?? 0) + 1)
  mintCache.delete(key)
  const storedKey = `fims.session|${key}`
  let token: null | string = null
  try {
    token = (JSON.parse(localStorage.getItem(storedKey) ?? 'null') as null | { token: string })?.token ?? null
  } catch {
    // corrupted or unavailable storage — nothing to revoke remotely
  }
  fimsDropSession(apiEndpoint, address)
  if (!token) return
  try {
    await fetch(`${apiEndpoint.replace(/\/+$/, '')}/fims/session`, {
      headers: { authorization: `Bearer ${token}` },
      method: 'DELETE',
    })
  } catch {
    // offline or API down — the token dies with its TTL anyway
  }
}

// Wipe every stored bearer session — the database reset path must not leave
// valid tokens behind for accounts that no longer exist locally.
export function fimsClearAllSessions(): void {
  // Bump the epoch of every in-flight mint BEFORE clearing: a mint resolving
  // after the wipe must self-revoke instead of persisting a live bearer for
  // a deleted account (the revoke path does the same per key).
  for (const key of mintCache.keys()) {
    mintEpoch.set(key, (mintEpoch.get(key) ?? 0) + 1)
  }
  sessionCache.clear()
  mintCache.clear()
  failureCache.clear()
  try {
    const keys = Object.keys(localStorage).filter((key) => key.startsWith('fims.session|'))
    for (const key of keys) {
      // Best-effort server-side revoke per stored token — localStorage keys
      // are `fims.session|<apiEndpoint>|<address>`, so the token itself can
      // be read straight from the entry.
      try {
        const stored = JSON.parse(localStorage.getItem(key) ?? 'null') as null | { token: string }
        const endpoint = key.slice('fims.session|'.length, key.lastIndexOf('|'))
        if (stored?.token && endpoint) {
          fetch(`${endpoint.replace(/\/+$/, '')}/fims/session`, {
            headers: { authorization: `Bearer ${stored.token}` },
            method: 'DELETE',
          }).catch(() => {})
        }
      } catch {
        // malformed entry — still removed below
      }
      localStorage.removeItem(key)
    }
  } catch {
    // storage unavailable
  }
}
