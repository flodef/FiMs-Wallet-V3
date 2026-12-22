import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Account } from '@workspace/db/account/account'
import { useAccountMessageSigner } from '@workspace/db-react/use-account-message-signer'
import { useIsAdmin } from '@workspace/db-react/use-is-admin'
import { useSetting } from '@workspace/db-react/use-setting'
import { env } from '@workspace/env/env'
import { fimsRetrySession, fimsSessionToken } from '@workspace/solana-client/fims-session'
import { useRef } from 'react'
import type {
  FimsAddressBookEntry,
  FimsAddressBookType,
  FimsConfig,
  FimsDashboardMetric,
  FimsHistoricPoint,
  FimsMeeting,
  FimsMeetingUploadUrl,
  FimsMemberSummary,
  FimsPricePoint,
  FimsToken,
  FimsTransaction,
  FimsUser,
  FimsUserAddress,
  FimsUserHistoricPoint,
  FimsVote,
  FimsVoteKind,
  FimsVoteStatus,
} from '../fims-api.ts'
import {
  FimsApiError,
  fimsBallotMessage,
  fimsGet,
  fimsGetAll,
  fimsLinkAddressMessage,
  fimsSignContent,
  fimsSignedFetch,
  fimsTokenGet,
  fimsTokenGetAll,
} from '../fims-api.ts'

export function useFimsEndpoint() {
  const [apiEndpoint] = useSetting('apiEndpoint')
  // The apiEndpoint override is admin-only: a rogue endpoint can serve poisoned
  // data (e.g. a fake address book) even though it cannot replay signatures.
  const isAdmin = useIsAdmin()
  return isAdmin ? (apiEndpoint ?? env('apiEndpoint')) : env('apiEndpoint')
}

// Database-rescue probe: when the API reports degraded mode, the UI shows a
// read-only banner and members know their positions come from sheet fallbacks.
export function useFimsHealth() {
  const apiEndpoint = useFimsEndpoint()
  return useQuery({
    queryFn: () => fimsGet<{ degraded: boolean; since: string | null }>(apiEndpoint, '/health'),
    queryKey: ['fims', 'health'],
    refetchInterval: 60_000,
    retry: false,
  })
}

export function useFimsUsers(params?: { address?: string }) {
  const apiEndpoint = useFimsEndpoint()
  return useQuery({
    queryFn: () => fimsGetAll<FimsUser>(apiEndpoint, '/users', params),
    queryKey: ['fims', 'users', params?.address],
  })
}

// Member-scoped reads NEVER resolve the wallet signer: they use the persisted
// session token when one exists and degrade to anonymous otherwise. Resolving
// a signer inside a query means a connect/sign popup can wedge the render
// forever (infinite skeleton) or spam the user unsolicited — sign-in is an
// explicit action, never a side effect of reading data.
export function useFimsSignedGet(account: Account | undefined) {
  const apiEndpoint = useFimsEndpoint()
  return async <T,>(path: string, params?: Record<string, string>): Promise<T> => {
    if (!account || account.type === 'Watched') return fimsGet<T>(apiEndpoint, path, params)
    return fimsTokenGet<T>(apiEndpoint, account.publicKey, path, params)
  }
}

// Same logic as useFimsSignedGet, but walks every page so callers keep
// receiving full datasets now that list endpoints are paginated.
export function useFimsSignedGetAll(account: Account | undefined) {
  const apiEndpoint = useFimsEndpoint()
  return async <T,>(path: string, params?: Record<string, string>): Promise<T[]> => {
    if (!account || account.type === 'Watched') return fimsGetAll<T>(apiEndpoint, path, params)
    return fimsTokenGetAll<T>(apiEndpoint, account.publicKey, path, params)
  }
}

export function useFimsMember(address: string, account?: Account, enabled = true) {
  const signedGet = useFimsSignedGet(account)
  const users = useQuery({
    // The query is SIGNED — firing it before the user consented would leak
    // "signer X reads target Y" to the API for any watched/custom address.
    enabled,
    queryFn: () => signedGet<FimsUser[]>('/users', { address }),
    queryKey: ['fims', 'users', address, account?.publicKey ?? 'anon'],
  })
  return { ...users, member: users.data?.[0] ?? null }
}

export function useFimsTransactions(params?: { userId?: number }, account?: Account, enabled = true) {
  const signedGetAll = useFimsSignedGetAll(account)
  return useQuery({
    // Without enabled the query still fires with no userId — the API then
    // returns every transaction the signer can see, an unbounded paginated
    // fetch whose rows must never leak into per-address calculations.
    enabled,
    queryFn: () =>
      signedGetAll<FimsTransaction>('/transactions', {
        ...(params?.userId ? { userId: String(params.userId) } : {}),
      }),
    queryKey: ['fims', 'transactions', params?.userId, account?.publicKey ?? 'anon'],
  })
}

export function useFimsDashboard() {
  const apiEndpoint = useFimsEndpoint()
  return useQuery({
    queryFn: () => fimsGet<FimsDashboardMetric[]>(apiEndpoint, '/dashboard'),
    queryKey: ['fims', 'dashboard'],
  })
}

export function useFimsTokens() {
  const apiEndpoint = useFimsEndpoint()
  return useQuery({
    queryFn: () => fimsGetAll<FimsToken>(apiEndpoint, '/tokens'),
    queryKey: ['fims', 'tokens'],
  })
}

export function useFimsHistoric() {
  const apiEndpoint = useFimsEndpoint()
  return useQuery({
    queryFn: () => fimsGetAll<FimsHistoricPoint>(apiEndpoint, '/historic'),
    queryKey: ['fims', 'historic'],
  })
}

export function useFimsUserHistoric(userId: number | undefined, account?: Account) {
  const signedGetAll = useFimsSignedGetAll(account)
  return useQuery({
    enabled: userId != null,
    queryFn: () => signedGetAll<FimsUserHistoricPoint>('/user-historic', { userId: String(userId) }),
    queryKey: ['fims', 'user-historic', userId, account?.publicKey ?? 'anon'],
  })
}

// Live member summary (invested / current value / P&L / rates) recomputed
// server-side from the ledger — null when the member is private to the
// caller or unknown, so callers hide the tile instead of showing zeros.
export function useFimsMemberSummary(userId: number | undefined, account?: Account) {
  const signedGet = useFimsSignedGet(account)
  return useQuery({
    enabled: userId != null,
    queryFn: () => signedGet<FimsMemberSummary | null>('/member-summary', { userId: String(userId) }),
    queryKey: ['fims', 'member-summary', userId, account?.publicKey ?? 'anon'],
  })
}

export function useFimsPrices(token?: string) {
  const apiEndpoint = useFimsEndpoint()
  return useQuery({
    queryFn: () => fimsGetAll<FimsPricePoint>(apiEndpoint, '/prices', token ? { token } : {}),
    queryKey: ['fims', 'prices', token],
  })
}

export function useFimsAddressBook(userId: number | undefined, account?: Account) {
  const signedGetAll = useFimsSignedGetAll(account)
  return useQuery({
    enabled: userId != null,
    queryFn: () => signedGetAll<FimsAddressBookEntry>('/address-book', { userId: String(userId) }),
    queryKey: ['fims', 'address-book', userId, account?.publicKey ?? 'anon'],
  })
}

export function useFimsMeetings(account: Account | undefined, enabled = true) {
  const signedGet = useFimsSignedGet(account)
  return useQuery({
    enabled,
    queryFn: () => signedGet<FimsMeeting[]>('/meetings'),
    queryKey: ['fims', 'meetings', account?.publicKey ?? 'anon'],
  })
}

export function useFimsMeetingCreate(account: Account) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { date: string; notes?: string; title: string }) =>
      signedFetch<FimsMeeting>('POST', '/meetings', input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'meetings'] }),
  })
}

export function useFimsMeetingUpdate(account: Account) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({
      id,
      ...input
    }: {
      date?: string
      durationSec?: null | number
      id: number
      notes?: string
      title?: string
    }) => signedFetch<FimsMeeting>('PATCH', `/meetings/${id}`, input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'meetings'] }),
  })
}

export function useFimsMeetingDelete(account: Account) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: number) => signedFetch<string>('DELETE', `/meetings/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'meetings'] }),
  })
}

export function useFimsMeetingUploadUrl(account: Account) {
  const signedFetch = useFimsSignedFetch(account)
  return useMutation({
    mutationFn: ({ bytes, id, mime }: { bytes: number; id: number; mime: string }) =>
      signedFetch<FimsMeetingUploadUrl>('POST', `/meetings/${id}/upload-url`, { bytes, mime }),
  })
}

export function useFimsMeetingUploadComplete(account: Account) {
  const queryClient = useQueryClient()
  const signedFetch = useFimsSignedFetch(account)
  return useMutation({
    mutationFn: ({
      bytes,
      file,
      id,
      mime,
      sha256,
    }: {
      bytes: number
      file: string
      id: number
      mime: string
      sha256: string
    }) => signedFetch<FimsMeeting>('POST', `/meetings/${id}/upload-complete`, { bytes, file, mime, sha256 }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'meetings'] }),
  })
}

// Explicit sign-in: the ONLY place a session mint should happen outside a
// write. The user clicks, expects one signature, the mint runs, and every
// fims query refetches — reads then pick the stored token up transparently.
export function useFimsSignIn(account: Account) {
  const apiEndpoint = useFimsEndpoint()
  const messageSigner = useAccountMessageSigner()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async () => {
      const signer = await messageSigner(account)
      // Clear any circuit-breaker/stale-token state first: this click IS the
      // user asking for a fresh prompt, so prior failures must not block it.
      fimsRetrySession(apiEndpoint, signer.address)
      await fimsSessionToken(apiEndpoint, signer)
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims'] }),
  })
}

// Signed mutations — the active account's keypair authenticates the request.
export function useFimsSignedFetch(account: Account) {
  const apiEndpoint = useFimsEndpoint()
  const messageSigner = useAccountMessageSigner()
  return async <T,>(method: 'DELETE' | 'PATCH' | 'POST', path: string, body?: unknown): Promise<T> => {
    const signer = await messageSigner(account)
    return fimsSignedFetch<T>(apiEndpoint, signer, method, path, body)
  }
}

export function useFimsAddressBookCreate(account: Account, userId: number) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { address: string; label: string; type: FimsAddressBookType }) =>
      signedFetch<FimsAddressBookEntry>('POST', '/address-book', { ...input, userId }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'address-book', userId] }),
  })
}

export function useFimsAddressBookUpdate(account: Account, userId: number) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, ...input }: { address?: string; id: number; label?: string; type?: FimsAddressBookType }) =>
      signedFetch<FimsAddressBookEntry>('PATCH', `/address-book/${id}`, input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'address-book', userId] }),
  })
}

export function useFimsUserUpdate(account: Account, userId: number) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { isPublic?: boolean; name?: string; riskTarget?: null | number }) =>
      signedFetch<FimsUser>('PATCH', `/users/${userId}`, input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['fims', 'users'] })
    },
  })
}

// Admin CRUD on members and ledger rows. The API checks the admin allowlist
// server-side — these hooks only exist so the admin UI can call the same
// signed endpoints. address/isPro are privileged fields.
export function useFimsAdminUserCreate(account: Account) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { address: string; isPublic?: boolean; name: string }) =>
      signedFetch<FimsUser>('POST', '/users', input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'users'] }),
  })
}

export function useFimsAdminUserUpdate(account: Account) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({
      id,
      ...input
    }: {
      address?: string
      id: number
      isPro?: boolean
      isPublic?: boolean
      name?: string
    }) => signedFetch<FimsUser>('PATCH', `/users/${id}`, input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'users'] }),
  })
}

export function useFimsAdminUserDelete(account: Account) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: number) => signedFetch<unknown>('DELETE', `/users/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'users'] }),
  })
}

export interface FimsAdminTxInput {
  amount?: null | string | undefined
  cost?: number | undefined
  date?: string | undefined
  donationAmount?: null | string | undefined
  donationTarget?: null | string | undefined
  movement: number
  token?: null | string | undefined
  type?: null | string | undefined
  userId: number
}

export function useFimsAdminTransactionCreate(account: Account) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: FimsAdminTxInput) => signedFetch<FimsTransaction>('POST', '/transactions', input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'transactions'] }),
  })
}

export function useFimsAdminTransactionUpdate(account: Account) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, ...input }: { id: number } & Partial<Omit<FimsAdminTxInput, 'userId'>>) =>
      signedFetch<FimsTransaction>('PATCH', `/transactions/${id}`, input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'transactions'] }),
  })
}

export function useFimsAdminTransactionDelete(account: Account) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: number) => signedFetch<unknown>('DELETE', `/transactions/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'transactions'] }),
  })
}

// Signed when possible so the API can answer myOptionId for the caller.
export function useFimsVotes(account?: Account) {
  const signedGet = useFimsSignedGet(account)
  return useQuery({
    queryFn: () => signedGet<FimsVote[]>('/votes'),
    queryKey: ['fims', 'votes', account?.publicKey ?? 'anon'],
  })
}

// Free tontine donation: after the on-chain send to the tontine wallet the
// API verifies the transaction (tontine actually credited, sender linked to
// the member) and writes the donation rows the weight/debt accounting reads.
export function useFimsRecordDonation(account: Account) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (signature: string) => signedFetch<FimsTransaction[]>('POST', '/donations', { signature }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['fims', 'transactions'] })
      queryClient.invalidateQueries({ queryKey: ['fims', 'user-historic'] })
    },
  })
}

export function useFimsCastBallot(account: Account, voteId: number) {
  const signedFetch = useFimsSignedFetch(account)
  const messageSigner = useAccountMessageSigner()
  const queryClient = useQueryClient()
  return useMutation({
    // Every ballot is a signed message: free for the member, non-replayable
    // for the community — the API verifies it against the canonical text.
    mutationFn: async (optionId: number) => {
      const ts = Date.now()
      const nonce = crypto.randomUUID()
      const signed = await fimsSignContent(
        await messageSigner(account),
        fimsBallotMessage(voteId, optionId, account.publicKey, ts, nonce),
      )
      return signedFetch<FimsVote>('POST', `/votes/${voteId}/ballot`, {
        nonce,
        optionId,
        signature: signed.signature,
        signedMessage: signed.signedMessage,
        ts,
      })
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'votes'] }),
  })
}

export function useFimsVoteCreate(account: Account) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: {
      closesAt?: string | undefined
      description?: string | undefined
      kind: FimsVoteKind
      options: string[]
      title: string
    }) => signedFetch<FimsVote>('POST', '/votes', input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'votes'] }),
  })
}

export function useFimsVoteUpdate(account: Account, voteId: number) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { status: FimsVoteStatus }) => signedFetch<FimsVote>('PATCH', `/votes/${voteId}`, input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'votes'] }),
  })
}

// Public runtime config — the proposal threshold (admin-tunable) and the
// total invested amount the eligibility check divides by.
export function useFimsConfig() {
  const apiEndpoint = useFimsEndpoint()
  return useQuery({
    queryFn: () => fimsGet<FimsConfig>(apiEndpoint, '/config'),
    queryKey: ['fims', 'config'],
  })
}

export function useFimsUpdateConfig(account: Account) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { proposalThreshold: number }) => signedFetch<FimsConfig>('PATCH', '/config', input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'config'] }),
  })
}

// Rebalance: converts `eurAmount` of `fromToken` into `toToken` — the API
// prices the units server-side and writes the two `conversion` transactions.
// requestId is generated once per mutation so network retries of the same
// call are deduplicated server-side instead of double-applying the pair.
export function useFimsConvert(account: Account) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  // The id is minted once per mutation lifecycle (not per mutationFn call):
  // TanStack retries re-invoke mutationFn, and those retries must carry the
  // SAME requestId for the server-side dedup to bite.
  const requestId = useRef('')
  return useMutation({
    mutationFn: (input: { eurAmount: number; fromToken: string; toToken: string }) => {
      if (!requestId.current) {
        requestId.current = crypto.randomUUID()
      }
      return signedFetch<FimsTransaction[]>('POST', '/conversions', { ...input, requestId: requestId.current })
    },
    onSettled: () => {
      requestId.current = ''
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'transactions'] }),
  })
}

export function useFimsAddressBookDelete(account: Account, userId: number) {
  const signedFetch = useFimsSignedFetch(account)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: number) => signedFetch<string>('DELETE', `/address-book/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims', 'address-book', userId] }),
  })
}

// Multi-wallet members: one user, several wallets. When an address is unknown
// to the API the member page proposes a name — three outcomes:
//   name free                 → self-register (POST /users)
//   name taken, ours          → link the wallet to that member (both wallets
//                               sign: request by an already-linked account,
//                               consent by the new one)
//   name taken, not ours      → server-side uniqueness rejects it
export function useFimsUserClaim(account: Account, accounts: Account[]) {
  const apiEndpoint = useFimsEndpoint()
  const messageSigner = useAccountMessageSigner()
  const signedGet = useFimsSignedGet(account)
  const queryClient = useQueryClient()
  const signerOf = async (a: Account) => messageSigner(a)
  return useMutation({
    mutationFn: async (name: string) => {
      const matches = await signedGet<FimsUser[]>('/users', { name })
      const existing = matches.find((u) => u.name.toLowerCase() === name.toLowerCase())
      if (!existing) {
        const signer = await signerOf(account)
        const user = await fimsSignedFetch<FimsUser>(apiEndpoint, signer, 'POST', '/users', {
          address: account.publicKey,
          name,
        })
        return { action: 'registered' as const, user }
      }
      const linkedAccount = accounts.find((a) => (existing.addresses ?? [existing.address]).includes(a.publicKey))
      if (!linkedAccount) {
        // The name belongs to someone else — or to us on a wallet not
        // imported here. Either way this wallet cannot prove ownership.
        throw new FimsApiError(403, `name already taken: ${name}`)
      }
      const consent = await fimsSignContent(
        await signerOf(account),
        fimsLinkAddressMessage(existing.id, account.publicKey),
      )
      await fimsSignedFetch<FimsUserAddress>(
        apiEndpoint,
        await signerOf(linkedAccount),
        'POST',
        `/users/${existing.id}/addresses`,
        {
          address: account.publicKey,
          signature: consent.signature,
          signedMessage: consent.signedMessage,
        },
      )
      return { action: 'linked' as const, user: existing }
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fims'] }),
  })
}
