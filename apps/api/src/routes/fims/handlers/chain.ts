import { Headers, HttpServerRequest } from '@effect/platform'
import { asc, eq, gt, or, sql } from 'drizzle-orm'
import { Effect, Either, Option } from 'effect'
import {
  chainRpcFallbackAllowed,
  chainRpcFallbackDecision,
  consumeChainFallbackQuota,
} from '../../../chain-fallback-quota.js'
import { addressBook, chainEvents, tokens, usedSignatures, userAddresses, users } from '../../../db/schema.js'
import { DatabaseError, DatabaseService, type Db, withDb } from '../../../db/service.js'
import { envInt } from '../../../env.js'
import { FIMS_TONTINE_ADDRESS, FIMS_TREASURY_ADDRESS } from '../../../fims-constants.js'
import {
  chainSymbolForMint,
  fetchHeliusAssets,
  fetchHeliusTransactions,
  HELIUS_GATEKEEPER_URL,
  HELIUS_RPC_URL,
  heliusApiKeys,
  heliusRpcProxyKey,
  normalizeGtfaTransaction,
} from '../../../helius.js'
import { firstForwardedIp, rateLimitIpHeader } from '../../../rate-limit.js'
import { AuthForbidden, isAdminAddress, verifyWalletRequest } from '../../../services/auth/service.js'
import { BadRequest, ChainUnavailable, RateLimited } from '../api.js'
import { addressLinkedToUser } from '../helpers.js'

export const handleChainLabels = () =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const signer = yield* verifyWalletRequest(request)
    const { rows } = yield* withDb((db) => loadChainLabels(db, Option.some(signer)))
    return rows.slice(0, CHAIN_ADDRESS_MAX)
  })

export const handleChainHistory = ({
  urlParams,
}: {
  urlParams: { address: string; cursor?: string | undefined; limit?: number | undefined }
}) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const signer = yield* verifyWalletRequest(request)
    // Allowlist before quota: a denied target should not burn the signer's
    // quota (the check is cheaper than the bucket write anyway).
    yield* assertChainAddressAllowed(signer, urlParams.address)
    yield* consumeChainQuota(request, signer)
    const keys = yield* heliusKeysOrFail
    const limit = Math.min(Math.max(1, Math.floor(urlParams.limit ?? 100)), 100)
    const page = yield* Effect.tryPromise({
      catch: chainUnavailable,
      try: () => fetchHeliusTransactions(keys, urlParams.address, { cursor: urlParams.cursor, limit }),
    })
    const { labels, symbols } = yield* withDb((db) => loadChainLabels(db, Option.some(signer)))
    const flat = new Map([...labels.entries()].map(([a, v]) => [a, v.label] as const))
    return {
      cursor: page.paginationToken ?? null,
      transactions: page.data
        .map((tx) => normalizeGtfaTransaction(tx, urlParams.address, flat, symbols))
        .filter((tx) => tx !== null),
    }
  })

export const handleChainAssets = ({ urlParams }: { urlParams: { address: string } }) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const signer = yield* verifyWalletRequest(request)
    // Allowlist before quota: a denied target should not burn the signer's
    // quota (the check is cheaper than the bucket write anyway).
    yield* assertChainAddressAllowed(signer, urlParams.address)
    yield* consumeChainQuota(request, signer)
    const keys = yield* heliusKeysOrFail
    const assets = yield* Effect.tryPromise({
      catch: chainUnavailable,
      try: () => fetchHeliusAssets(keys, urlParams.address),
    })
    // FiMs-family mints have no Helius price feed — the `tokens` table is the
    // protocol's own source: `value` is EUR per unit, and the USDC row gives
    // the EUR→USD conversion so the chain reader can price the P&L.
    const { symbols, tokenRows } = yield* withDb((db) => loadChainLabels(db, Option.some(signer)))
    const usdcEur = tokenRows.find((row) => row.symbol === 'USDC')?.value ?? null
    const eurToUsd = usdcEur && usdcEur > 0 ? 1 / usdcEur : null
    const fimsUsdByMint = new Map(
      eurToUsd === null
        ? []
        : tokenRows
            .filter((row) => row.address && row.value !== null && row.value > 0)
            .map((row) => [row.address as string, (row.value as number) * eurToUsd]),
    )
    return assets.map((asset) => ({
      ...asset,
      symbol: asset.mint ? (asset.symbol ?? chainSymbolForMint(asset.mint, symbols)) : 'SOL',
      usdPrice: asset.usdPrice ?? (asset.mint ? (fimsUsdByMint.get(asset.mint) ?? null) : null),
    }))
  })

// ─── On-chain tx reader ─────────────────────────────────────────────────────
// Helius calls are proxied here so the API key(s) stay server-side. Labels let
// the UI render "Tontine", "FiMs Treasury", member names or CEX labels instead
// of raw addresses.

const CHAIN_ADDRESS_MAX = 200

interface ChainLabelRow {
  address: string
  kind: 'cex' | 'member' | 'other' | 'tontine' | 'treasury'
  label: string
}

// Every address the reader can name, in precedence order: built-ins first,
// then the caller's OWN address-book entries, then members. Non-public
// members are only named for themselves and admins — a private member's
// wallets and name never leak through labels. Address-book entries stay
// private to their owner: another member's labels can neither leak their
// book nor let a member stamp a spoofed name onto shared history.
interface ChainLabelsSnapshot {
  labels: Map<string, { kind: ChainLabelRow['kind']; label: string }>
  rows: ChainLabelRow[]
  symbols: Map<string, string>
  tokenRows: { address: null | string; symbol: string; value: null | number }[]
}

// Members, aliases, address books and token prices change rarely but were
// re-queried on every chain call — 4 round-trips each. A short per-instance
// cache keeps responses fresh enough while cutting the DB load sharply.
const CHAIN_LABELS_TTL_MS = 60_000
const chainLabelsCache = new Map<string, { expires: number; value: ChainLabelsSnapshot }>()

async function loadChainLabels(db: Db, signer: Option.Option<string>): Promise<ChainLabelsSnapshot> {
  const signerAddress = Option.getOrNull(signer)
  const cacheKey = `${signerAddress ?? ''}|${signerAddress !== null && isAdminAddress(signerAddress)}`
  const hit = chainLabelsCache.get(cacheKey)
  if (hit && hit.expires > Date.now()) return hit.value

  const value = await loadChainLabelsUncached(db, signerAddress)
  if (chainLabelsCache.size > 500) chainLabelsCache.clear()
  chainLabelsCache.set(cacheKey, { expires: Date.now() + CHAIN_LABELS_TTL_MS, value })
  return value
}

async function loadChainLabelsUncached(db: Db, signerAddress: null | string) {
  const memberVisible = (() => {
    if (!signerAddress) return eq(users.isPublic, true)
    if (isAdminAddress(signerAddress)) return undefined
    return or(eq(users.isPublic, true), addressLinkedToUser(signerAddress))
  })()
  const ownBook =
    signerAddress === null
      ? sql`false`
      : isAdminAddress(signerAddress)
        ? undefined
        : sql`${addressBook.userId} in (select id from ${users} where ${addressLinkedToUser(signerAddress)})`
  const [memberRows, aliasRows, bookRows, tokenRows] = await Promise.all([
    db.select({ address: users.address, name: users.name }).from(users).where(memberVisible),
    db
      .select({ address: userAddresses.address, name: users.name })
      .from(userAddresses)
      .innerJoin(users, eq(userAddresses.userId, users.id))
      .where(memberVisible),
    db
      .select({ address: addressBook.address, label: addressBook.label, type: addressBook.type })
      .from(addressBook)
      .where(ownBook),
    db.select({ address: tokens.address, symbol: tokens.symbol, value: tokens.value }).from(tokens),
  ])

  const labels = new Map<string, { kind: ChainLabelRow['kind']; label: string }>()
  labels.set(FIMS_TREASURY_ADDRESS, { kind: 'treasury', label: 'FiMs Treasury' })
  labels.set(FIMS_TONTINE_ADDRESS, { kind: 'tontine', label: 'Tontine' })
  const put = (address: string, kind: ChainLabelRow['kind'], label: string) => {
    if (!labels.has(address)) labels.set(address, { kind, label })
  }
  for (const row of bookRows) {
    put(row.address, row.type === 'other' ? 'other' : 'cex', row.label || row.type)
  }
  for (const row of memberRows) put(row.address, 'member', row.name)
  for (const row of aliasRows) put(row.address, 'member', row.name)

  const symbols = new Map<string, string>()
  for (const row of tokenRows) {
    if (row.address) symbols.set(row.address, row.symbol)
  }

  const rows: ChainLabelRow[] = [...labels.entries()].map(([address, { kind, label }]) => ({
    address,
    kind,
    label,
  }))
  return { labels, rows, symbols, tokenRows }
}

// Upstream failures never reach the client verbatim — an RPC error body or
// a fetch error can embed the endpoint URL (and its ?api-key). Detail stays
// in the server logs; the member gets a generic, retryable reason.
const chainUnavailable = (cause: unknown) => {
  console.error('chain provider failure', cause)
  return new ChainUnavailable({ reason: 'chain provider temporarily unavailable — retry shortly' })
}

// The chain reader proxies PAID Helius calls — an abused wallet key must not
// be able to burn the shared provider budget. Three buckets over the
// rate_limits retention window (rows purge after ~10 min): per signer, per
// client IP (a throwaway keypair per request dodges the signer bucket, the
// IP does not) and one global ceiling bounding the whole Helius spend.
const CHAIN_WINDOW_MS = 10 * 60 * 1000
const chainQuotas = () => ({
  global: envInt('CHAIN_READS_GLOBAL_PER_WINDOW', 3000),
  ip: envInt('CHAIN_READS_PER_IP_PER_WINDOW', 120),
  signer: envInt('CHAIN_READS_PER_SIGNER_PER_WINDOW', 60),
})

// Same edge-stamped header as the HTTP rate limiter (shared policy lives in
// rate-limit.ts): read exactly one platform-owned header, first hop only.
const chainClientIp = (request: HttpServerRequest.HttpServerRequest) => {
  const name = rateLimitIpHeader(process.env).toLowerCase()
  return firstForwardedIp(Option.getOrElse(Headers.get(request.headers, name), () => undefined))
}

// Inner form keeps the real database cause so the degraded-mode fallback in
// handleChainRpc can tell an infrastructure outage (Neon quota, socket) apart
// from any other failure. The wrapper preserves the historical fail-closed
// mapping for every other caller.
const bumpBucketInner = (bucket: string) =>
  Effect.gen(function* () {
    const { db } = yield* DatabaseService
    const windowStart = new Date(Math.floor(Date.now() / CHAIN_WINDOW_MS) * CHAIN_WINDOW_MS)
    const result = yield* Effect.tryPromise({
      catch: (cause) => new DatabaseError({ cause }),
      try: () =>
        db.execute(sql`
          INSERT INTO rate_limits (bucket, window_start, count)
          VALUES (${bucket}, ${windowStart.toISOString()}, 1)
          ON CONFLICT (bucket, window_start) DO UPDATE SET count = rate_limits.count + 1
          RETURNING count
        `),
    })
    return Number((result as unknown as { rows?: { count: number }[] }).rows?.[0]?.count ?? 0)
  })

const bumpBucket = (bucket: string) =>
  bumpBucketInner(bucket).pipe(Effect.mapError(() => new RateLimited({ reason: 'rate limiter unavailable' })))

const consumeChainQuota = (request: HttpServerRequest.HttpServerRequest, signer: string) =>
  Effect.gen(function* () {
    const quotas = chainQuotas()
    // Unbounded: three independent counters on the same connection pool —
    // serializing them would add ~2 Neon round-trips of latency per read.
    const [bySigner, byIp, global] = yield* Effect.all(
      [
        bumpBucket(`chain:signer:${signer}`),
        bumpBucket(`chain:ip:${chainClientIp(request)}`),
        bumpBucket('chain:global'),
      ],
      { concurrency: 'unbounded' },
    )
    if (bySigner > quotas.signer || byIp > quotas.ip || global > quotas.global) {
      return yield* Effect.fail(new RateLimited({ reason: 'chain read quota exceeded — retry in a few minutes' }))
    }
  })

// The proxy burns a PAID Helius budget and exposes member history (audit
// M-8). A signer may read:
//   - protocol addresses the product displays (tontine pot, treasury);
//   - its own address, and every address linked to its member (canonical +
//     aliases);
//   - members that chose a public profile (their dashboard is public anyway);
//   - NON-member addresses in its member's own address book.
// The book clause is self-serve by design — any member can index arbitrary
// non-member addresses, bounded by the signer/IP/global quotas rather than
// by the allowlist. But it must not punch through member privacy: booking
// a PRIVATE member's (or alias) address does NOT make it readable, hence
// the NOT EXISTS guard below. And it is one-directional — a local Watched
// account never syncs to the server book, so watching an address does not
// by itself make it readable; the member adds it to the book explicitly.
// Admins stay unrestricted. Anything else — unknown OR private member —
// fails with the SAME error, so the endpoint is not a membership oracle.
const CHAIN_PUBLIC_TARGETS = new Set([FIMS_TONTINE_ADDRESS, FIMS_TREASURY_ADDRESS])
export const chainTargetAllowed = async (db: Db, signer: string, target: string): Promise<boolean> => {
  if (isAdminAddress(signer) || CHAIN_PUBLIC_TARGETS.has(target) || signer === target) return true
  const rows = await db.execute(sql`
    WITH me AS (
      SELECT ${users.id} AS id FROM ${users} WHERE ${addressLinkedToUser(signer)} LIMIT 1
    ),
    target_member AS (
      -- no LIMIT: an address can map to several member rows and the EXISTS
      -- checks below are already set-valued — a LIMIT 1 would evaluate the
      -- policy against an ARBITRARY row (e.g. hiding a public member).
      SELECT ${users.id} AS id, ${users.isPublic} AS is_public FROM ${users}
      WHERE ${users.address} = ${target}
        OR ${users.id} IN (SELECT ${userAddresses.userId} FROM ${userAddresses} WHERE ${userAddresses.address} = ${target})
    )
    SELECT
      EXISTS (SELECT 1 FROM me JOIN target_member ON me.id = target_member.id) AS own,
      EXISTS (SELECT 1 FROM target_member WHERE is_public) AS public_member,
      EXISTS (
        SELECT 1 FROM ${addressBook} WHERE ${addressBook.address} = ${target}
          AND ${addressBook.userId} IN (SELECT id FROM me)
          AND NOT EXISTS (SELECT 1 FROM target_member)
      ) AS in_book
  `)
  const row = (rows as unknown as { rows?: { in_book: boolean; own: boolean; public_member: boolean }[] }).rows?.[0]
  return !!row && (row.own || row.public_member || row.in_book)
}

const assertChainAddressAllowed = (signer: string, target: string) =>
  Effect.gen(function* () {
    const allowed = yield* withDb((db) => chainTargetAllowed(db, signer, target))
    if (!allowed) {
      return yield* Effect.fail(new AuthForbidden({ address: signer }))
    }
  })

const heliusKeysOrFail = Effect.gen(function* () {
  const keys = heliusApiKeys()
  if (!keys.length) return yield* Effect.fail(new ChainUnavailable({ reason: 'HELIUS_API_KEY is not configured' }))
  return keys
})

// ─── Public JSON-RPC relay ─────────────────────────────────────────────────
// The browser points its Solana client here instead of embedding an API key
// in the bundle (audit: the /fims/chain/* readers already prove the pattern).
// Anonymous by design — watched wallets read without signing — so the paid
// Helius budget is protected by a strict method allowlist plus IP + global
// quotas. getProgramAccounts stays out: scans are the classic quota-killer.
const CHAIN_RPC_METHODS = new Set([
  'getAccountInfo',
  'getBalance',
  'getBlock',
  'getBlockCommitment',
  'getBlockHeight',
  'getBlockProduction',
  'getBlockTime',
  'getBlocks',
  'getBlocksWithLimit',
  'getClusterNodes',
  'getEpochInfo',
  'getEpochSchedule',
  'getFeeForMessage',
  'getFirstAvailableBlock',
  'getGenesisHash',
  'getHealth',
  'getHighestSnapshotSlot',
  'getIdentity',
  'getInflationGovernor',
  'getInflationRate',
  'getInflationReward',
  'getLargestAccounts',
  'getLatestBlockhash',
  'getLeaderSchedule',
  'getMaxRetransmitSlot',
  'getMaxShredInsertSlot',
  'getMinimumBalanceForRentExemption',
  'getMultipleAccounts',
  'getRecentPerformanceSamples',
  'getRecentPrioritizationFees',
  'getSignatureStatuses',
  'getSignaturesForAddress',
  'getSlot',
  'getSlotLeader',
  'getSlotLeaders',
  'getStakeActivation',
  'getStakeMinimumDelegation',
  'getSupply',
  'getTokenAccountBalance',
  'getTokenAccountsByDelegate',
  'getTokenAccountsByOwner',
  'getTokenLargestAccounts',
  'getTokenSupply',
  'getTransaction',
  'getTransactionCount',
  'getVersion',
  'getVoteAccounts',
  'isBlockhashValid',
  'minimumLedgerSlot',
  'simulateTransaction',
  'sendTransaction',
  'getAsset',
  'getAssetProof',
  'getAssets',
  'getAssetsByOwner',
])
const CHAIN_RPC_BATCH_MAX = 20
const CHAIN_RPC_TIMEOUT_MS = 25_000

const isRpcCall = (call: unknown): call is { id?: unknown; method: string; params?: unknown } =>
  typeof call === 'object' &&
  call !== null &&
  typeof (call as { method?: unknown }).method === 'string' &&
  CHAIN_RPC_METHODS.has((call as { method: string }).method)

export const handleChainRpc = ({ payload }: { payload: unknown }) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const quotas = chainQuotas()
    const ip = chainClientIp(request)
    const quotaOutcome = yield* Effect.either(
      Effect.all([bumpBucketInner(`chain:rpc:ip:${ip}`), bumpBucketInner('chain:global')], {
        concurrency: 'unbounded',
      }),
    )
    let fallbackActive = false
    if (Either.isRight(quotaOutcome)) {
      const [byIp, global] = quotaOutcome.right
      if (byIp > quotas.ip || global > quotas.global) {
        return yield* Effect.fail(new RateLimited({ reason: 'chain read quota exceeded — retry in a few minutes' }))
      }
    } else if (chainRpcFallbackDecision(quotaOutcome.left) === 'fallback') {
      // Database down on an infrastructure error: keep read-only balance
      // traffic alive through the in-memory fallback quota instead of
      // failing the whole wallet closed.
      fallbackActive = true
    } else {
      return yield* Effect.fail(new RateLimited({ reason: 'rate limiter unavailable' }))
    }

    const calls = Array.isArray(payload) ? payload : [payload]
    if (!calls.length || calls.length > CHAIN_RPC_BATCH_MAX || !calls.every(isRpcCall)) {
      return yield* Effect.fail(new BadRequest({ reason: 'unsupported JSON-RPC payload' }))
    }

    if (fallbackActive) {
      if (!chainRpcFallbackAllowed(calls)) {
        return yield* Effect.fail(new RateLimited({ reason: 'rate limiter unavailable' }))
      }
      if (!consumeChainFallbackQuota({ calls, ip })) {
        return yield* Effect.fail(new RateLimited({ reason: 'chain read quota exceeded — retry in a few minutes' }))
      }
    }

    const key = yield* Effect.try({
      catch: () => new ChainUnavailable({ reason: 'rpc relay is not configured' }),
      try: () => heliusRpcProxyKey(),
    })
    // Reads take the low-latency Gatekeeper path. Signed sends go to the stable
    // endpoint with MEV Protect — member swaps never route through validators
    // statistically linked to sandwich attacks.
    const sends = calls.some((c) => c.method === 'sendTransaction')
    const target = sends
      ? `${HELIUS_RPC_URL}?api-key=${key}&mev-protect=true`
      : `${HELIUS_GATEKEEPER_URL}?api-key=${key}`
    return yield* Effect.tryPromise({
      catch: () => new ChainUnavailable({ reason: 'upstream rpc failed' }),
      try: async () => {
        const res = await fetch(target, {
          body: JSON.stringify(payload),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
          signal: AbortSignal.timeout(CHAIN_RPC_TIMEOUT_MS),
        })
        if (!res.ok) throw new Error(`upstream ${res.status}`)
        return (await res.json()) as unknown
      },
    })
  })

// ─── Helius webhook → realtime events ──────────────────────────────────────
// Helius POSTs enhanced transactions for the watched protocol addresses.
// Auth: shared secret in x-helius-auth (configured when the webhook was
// created) — fail closed: no secret configured means the endpoint stays off.
// Each tx inserts one chain_events row per watched address; signatures are
// deduped via used_signatures so a retried delivery is a no-op.
const webhookSecret = () => {
  const secret = process.env['HELIUS_WEBHOOK_SECRET']?.trim()
  if (!secret) throw new Error('webhook not configured')
  return secret
}

export const handleChainWebhook = ({ payload }: { payload: unknown }) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const secret = yield* Effect.try({
      catch: () => new ChainUnavailable({ reason: 'webhook not configured' }),
      try: webhookSecret,
    })
    // Helius delivers its authHeader as `Authorization` — accept x-helius-auth
    // too so a manual curl replay works for debugging.
    const given =
      Option.getOrElse(Headers.get(request.headers, 'authorization'), () => '') ||
      Option.getOrElse(Headers.get(request.headers, 'x-helius-auth'), () => '')
    if (given !== secret) return yield* Effect.fail(new AuthForbidden({ address: 'webhook' }))

    const txs = Array.isArray(payload) ? payload : []
    const rows = txs.flatMap((tx) => {
      const signature =
        typeof (tx as { signature?: unknown })?.signature === 'string' ? (tx as { signature: string }).signature : null
      if (!signature) return []
      const accounts = Array.isArray((tx as { accountData?: unknown })?.accountData)
        ? (tx as { accountData: { account?: string }[] }).accountData
        : []
      return [...new Set(accounts.map((a) => a.account).filter((a): a is string => typeof a === 'string'))].map(
        (address) => ({ address, signature }),
      )
    })
    yield* withDb(async (db) => {
      for (const tx of txs) {
        const signature = (tx as { signature?: string }).signature
        if (!signature) continue
        const claim = await db
          .insert(usedSignatures)
          .values({ signature: `webhook:${signature}` })
          .onConflictDoNothing()
          .returning()
        if (!claim.length) continue // redelivery — already recorded
        const mine = rows.filter((row) => row.signature === signature)
        if (mine.length) await db.insert(chainEvents).values(mine)
      }
    })
    return { recorded: rows.length }
  })

// Cursor feed polled by the client: events with id > `after`, oldest first.
// Anonymous + IP-quota'd — watched addresses are public on-chain data anyway.
export const handleChainEvents = ({ urlParams }: { urlParams: { after?: number | undefined } }) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const quotas = chainQuotas()
    const [byIp, global] = yield* Effect.all(
      [bumpBucket(`chain:events:ip:${chainClientIp(request)}`), bumpBucket('chain:global')],
      { concurrency: 'unbounded' },
    )
    if (byIp > quotas.ip || global > quotas.global) {
      return yield* Effect.fail(new RateLimited({ reason: 'chain read quota exceeded — retry in a few minutes' }))
    }
    const { db } = yield* DatabaseService
    const events = yield* Effect.tryPromise({
      catch: () => new RateLimited({ reason: 'events unavailable' }),
      try: () =>
        db
          .select({ address: chainEvents.address, id: chainEvents.id, signature: chainEvents.signature })
          .from(chainEvents)
          .where(gt(chainEvents.id, urlParams.after ?? 0))
          .orderBy(asc(chainEvents.id))
          .limit(100),
    })
    return events
  })
