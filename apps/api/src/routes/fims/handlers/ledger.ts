import { HttpServerRequest } from '@effect/platform'
import { and, asc, desc, eq, inArray, isNull, or, type SQL } from 'drizzle-orm'
import { Effect, Option, type Schema } from 'effect'
import {
  addressBook,
  dashboardMetrics,
  historic,
  prices,
  tokens,
  transactions,
  userHistoric,
  users,
} from '../../../db/schema.js'
import { withDb } from '../../../db/service.js'
import {
  sheetDashboard,
  sheetHistoric,
  sheetMembers,
  sheetPrices,
  sheetTokens,
  sheetTransactions,
  sheetUserHistoric,
  withDegraded,
} from '../../../degraded.js'
import { memberCirculation, memberSummary } from '../../../member-stats.js'
import {
  isAdminAddress,
  optionalWalletRequest,
  requireAdmin,
  verifyWalletRequest,
} from '../../../services/auth/service.js'
import { BadRequest, type CreateTransactionBody, type UpdateTransactionBody } from '../api.js'
import {
  addressLinkedToUser,
  auditAdmin,
  deriveTransactionType,
  insertFailed,
  notFound,
  ownerAddressOfTransaction,
  pageParams,
  userAccessOfId,
  visibilityFilter,
} from '../helpers.js'

export const handleTransactions = ({
  urlParams,
}: {
  urlParams: {
    address?: string | undefined
    limit?: number | undefined
    offset?: number | undefined
    userId?: number | undefined
  }
}) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const signer = yield* optionalWalletRequest(request)
    const { limit, offset } = pageParams(urlParams)
    const filters: SQL[] = []
    if (urlParams.address) filters.push(eq(transactions.address, urlParams.address))
    if (urlParams.userId !== undefined) filters.push(eq(transactions.userId, urlParams.userId))
    // Rows without an owner (userId null → leftJoin yields null users.id)
    // are community-level data and stay public.
    const privacy = Option.match(signer, {
      onNone: () => or(isNull(users.id), eq(users.isPublic, true)),
      onSome: (s) =>
        isAdminAddress(s) ? undefined : or(isNull(users.id), eq(users.isPublic, true), addressLinkedToUser(s)),
    })
    if (privacy) filters.push(privacy)
    const signerAddress = Option.getOrNull(signer)
    return yield* withDegraded(
      withDb((db) =>
        db
          .select({ tx: transactions })
          .from(transactions)
          .leftJoin(users, eq(transactions.userId, users.id))
          .where(filters.length ? and(...filters) : undefined)
          .orderBy(desc(transactions.date), desc(transactions.id))
          .limit(limit)
          .offset(offset),
      ).pipe(Effect.map((rows) => rows.map((r) => r.tx))),
      () =>
        Effect.promise(async () => {
          // Sheet fallback: the v1 feed the ledger was migrated from.
          // Visibility mirrors the database path — public members for
          // everyone, private ones only for themselves and admins, rows
          // without an owner stay community-public. The sheet is already
          // newest-first, matching the API ordering.
          const members = await sheetMembers().catch(() => [])
          const memberOf = new Map(members.map((m) => [m.id, m]))
          const admin = signerAddress !== null && isAdminAddress(signerAddress)
          const rows = await sheetTransactions()
          return rows
            .filter((row) => {
              if (urlParams.address && row.address !== urlParams.address) return false
              if (urlParams.userId !== undefined && row.userId !== urlParams.userId) return false
              if (admin) return true
              if (row.userId === null) return true
              const owner = memberOf.get(row.userId)
              if (!owner) return false
              return owner.isPublic || owner.address === signerAddress
            })
            .slice(offset, offset + limit)
        }),
    )
  })

export const handleCreateTransaction = ({ payload }: { payload: Schema.Schema.Type<typeof CreateTransactionBody> }) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const signer = yield* verifyWalletRequest(request)
    yield* requireAdmin(signer)
    yield* userAccessOfId(payload.userId)
    // Exchange tagging is scoped to the transaction owner's own
    // address book: an entry in ANOTHER member's book must not
    // reclassify this member's flows (that would let anyone skew
    // the community accounting by tagging shared exchange wallets).
    const cexRows = yield* withDb((db) =>
      db
        .select({ id: addressBook.id })
        .from(addressBook)
        .where(
          and(
            eq(addressBook.address, payload.address),
            eq(addressBook.userId, payload.userId),
            inArray(addressBook.type, ['binance', 'coinbase', 'nexo']),
          ),
        ),
    )
    const type = payload.type ?? deriveTransactionType(payload.movement, payload.cost ?? 0, cexRows.length > 0)
    // A donation without a target is ambiguous bookkeeping: 'tontine'
    // means the gifted token lands in the shared pot's wallet (the
    // account contents must equal the matching transactions exactly)

    // anything else ('association', …) is a gift to an external
    // organism. Reject rather than guess.
    if (type === 'donation' && !payload.donationTarget)
      return yield* Effect.fail(new BadRequest({ reason: 'donationTarget is required for a donation' }))
    // donationAmount is an extra gift outflow on top of `amount`
    // (e.g. a withdrawal also carrying its tontine share): it needs a
    // target, stays positive, and only makes sense on outflow rows.
    if (payload.donationAmount != null) {
      if (type === 'donation' || type === 'payment' || type === 'tontine')
        return yield* Effect.fail(new BadRequest({ reason: `donationAmount is redundant on a ${type} row` }))
      if (!payload.donationTarget)
        return yield* Effect.fail(new BadRequest({ reason: 'donationTarget is required when donationAmount is set' }))
      if (Number(payload.donationAmount) <= 0 || payload.amount == null || Number(payload.amount) >= 0)
        return yield* Effect.fail(
          new BadRequest({ reason: 'donationAmount requires a positive value on an outflow (amount < 0)' }),
        )
    }
    const rows = yield* withDb((db) =>
      db
        .insert(transactions)
        .values({
          ...payload,
          amount: payload.amount == null ? null : String(payload.amount),
          donationAmount: payload.donationAmount == null ? null : String(payload.donationAmount),
          type,
        })
        .returning(),
    )
    const created = rows[0]
    if (!created) return yield* Effect.fail(insertFailed())
    yield* auditAdmin(signer, 'create_transaction', String(created.id), payload)
    return created
  })

export const handleUpdateTransaction = ({
  path,
  payload,
}: {
  path: { id: number }
  payload: Schema.Schema.Type<typeof UpdateTransactionBody>
}) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const signer = yield* verifyWalletRequest(request)
    yield* requireAdmin(signer)
    yield* ownerAddressOfTransaction(path.id)
    // Same embedded-gift rule as createTransaction, checked against the
    // merged row (existing + patch) so a partial update cannot leave an
    // incoherent donation_amount/donation_target pair.
    if (payload.donationAmount !== undefined || payload.donationTarget !== undefined) {
      const existing = yield* withDb((db) => db.select().from(transactions).where(eq(transactions.id, path.id)))
      const merged = { ...existing[0], ...payload }
      if (merged.donationAmount != null) {
        if (merged.type === 'donation' || merged.type === 'payment' || merged.type === 'tontine')
          return yield* Effect.fail(new BadRequest({ reason: `donationAmount is redundant on a ${merged.type} row` }))
        if (!merged.donationTarget)
          return yield* Effect.fail(new BadRequest({ reason: 'donationTarget is required when donationAmount is set' }))
        if (Number(merged.donationAmount) <= 0 || merged.amount == null || Number(merged.amount) >= 0)
          return yield* Effect.fail(
            new BadRequest({ reason: 'donationAmount requires a positive value on an outflow (amount < 0)' }),
          )
      }
    }
    const { amount: _amount, donationAmount: _donationAmount, ...rest } = payload
    const rows = yield* withDb((db) =>
      db
        .update(transactions)
        .set({
          ...rest,
          ...(_amount !== undefined ? { amount: _amount == null ? null : String(_amount) } : {}),
          ...(_donationAmount !== undefined
            ? { donationAmount: _donationAmount == null ? null : String(_donationAmount) }
            : {}),
        })
        .where(eq(transactions.id, path.id))
        .returning(),
    )
    const updated = rows[0]
    if (!updated) return yield* Effect.fail(notFound(`transaction ${path.id}`))
    yield* auditAdmin(signer, 'update_transaction', String(path.id), payload)
    return updated
  })

export const handleDeleteTransaction = ({ path }: { path: { id: number } }) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const signer = yield* verifyWalletRequest(request)
    yield* requireAdmin(signer)
    yield* ownerAddressOfTransaction(path.id)
    const rows = yield* withDb((db) =>
      db.delete(transactions).where(eq(transactions.id, path.id)).returning({ id: transactions.id }),
    )
    if (!rows[0]) return yield* Effect.fail(notFound(`transaction ${path.id}`))
    yield* auditAdmin(signer, 'delete_transaction', String(path.id))
    return `deleted transaction ${path.id}`
  })

export const handleTokens = ({
  urlParams,
}: {
  urlParams: { limit?: number | undefined; offset?: number | undefined }
}) => {
  const { limit, offset } = pageParams(urlParams)
  return withDegraded(
    withDb((db) => db.select().from(tokens).orderBy(asc(tokens.symbol)).limit(limit).offset(offset)),
    () =>
      Effect.promise(async () => {
        const now = new Date()
        return (await sheetTokens())
          .sort((a, b) => (a.symbol < b.symbol ? -1 : 1))
          .slice(offset, offset + limit)
          .map((t) => ({
            address: t.address,
            description: t.description,
            duration: t.duration,
            inceptionPrice: t.inceptionPrice,
            inceptionRatio: t.inceptionYield,
            label: t.name,
            symbol: t.symbol,
            updatedAt: now,
            value: t.value,
            volatility: t.volatility,
            yearlyYield: t.yearlyYield,
          }))
      }),
  )
}

export const handleHistoric = ({
  urlParams,
}: {
  urlParams: { limit?: number | undefined; offset?: number | undefined }
}) => {
  const { limit, offset } = pageParams(urlParams)
  return withDegraded(
    withDb((db) => db.select().from(historic).orderBy(asc(historic.date)).limit(limit).offset(offset)),
    // Sheet fallback: the Historic tab (A date, B invested, D assets) —
    // public community data, ascending like the database ordering.
    () => Effect.promise(async () => (await sheetHistoric()).slice(offset, offset + limit)),
  )
}

export const handleUserHistoric = ({
  urlParams,
}: {
  urlParams: { limit?: number | undefined; offset?: number | undefined; userId?: number | undefined }
}) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const signer = yield* optionalWalletRequest(request)
    const signerAddress = Option.getOrNull(signer)
    const { limit, offset } = pageParams(urlParams)
    return yield* withDegraded(
      Effect.gen(function* () {
        const filters: SQL[] = []
        if (urlParams.userId !== undefined) filters.push(eq(userHistoric.userId, urlParams.userId))
        const privacy = visibilityFilter(signer)
        if (privacy) filters.push(privacy)
        const rows = yield* withDb((db) =>
          db
            .select({ point: userHistoric })
            .from(userHistoric)
            .innerJoin(users, eq(userHistoric.userId, users.id))
            .where(filters.length ? and(...filters) : undefined)
            .orderBy(asc(userHistoric.date), asc(userHistoric.userId))
            .limit(limit)
            .offset(offset),
        )
        return rows.map((r) => r.point)
      }),
      () =>
        Effect.promise(async () => {
          // Sheet reconstruction: each member has a history tab named after
          // their legacy id (A = date serial, C = invested, I = total).
          // Without a userId the database path returns every visible row —
          // an unbounded multi-member read the sheet layout cannot serve,
          // so degraded mode answers empty instead. Visibility mirrors the
          // summary fallback: public members for everyone, private ones only
          // for themselves and admins.
          if (urlParams.userId === undefined) return []
          const members = await sheetMembers().catch(() => [])
          const member = members.find((m) => m.id === urlParams.userId)
          if (!member) return []
          const admin = signerAddress !== null && isAdminAddress(signerAddress)
          if (!admin && !member.isPublic && member.address !== signerAddress) return []
          const points = await sheetUserHistoric(urlParams.userId)
          return points.slice(offset, offset + limit)
        }),
    )
  })

// Live member summary: recomputed from the ledger on every call (the sheet
// formulas, see member-stats.ts). Null when the user is unknown or private
// to the caller — identical visibility to the transactions feed.
export const handleMemberSummary = ({ urlParams }: { urlParams: { userId: number } }) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const signer = yield* optionalWalletRequest(request)
    const signerAddress = Option.getOrNull(signer)
    return yield* withDegraded(
      Effect.gen(function* () {
        const privacy = visibilityFilter(signer)
        const visible = yield* withDb((db) =>
          db
            .select({ id: users.id })
            .from(users)
            .where(privacy ? and(eq(users.id, urlParams.userId), privacy) : eq(users.id, urlParams.userId)),
        )
        if (!visible.length) return null
        return yield* withDb((db) => memberSummary(db, urlParams.userId))
      }),
      () =>
        Effect.promise(async () => {
          // Sheet reconstruction: positions, total, invested, profit and
          // yearly yield come from the Portfolio tab (the v1 source), prices
          // from the Tokens tab. The profit RATIO is recomputed as
          // profit/invested (the sheet's own ratio column counts differently
          // and is deliberately ignored — v1 displays 85.71/715 = 11.99%).
          // Ledger-only fields — donations and deposit aggregates — still
          // report null rather than a plausible-looking lie. Visibility
          // rules mirror the database path: public members for everyone,
          // private ones only for themselves and admins.
          const [members, sheetPrices] = await Promise.all([sheetMembers(), sheetTokens()])
          const member = members.find((m) => m.id === urlParams.userId)
          if (!member) return null
          const admin = signerAddress !== null && isAdminAddress(signerAddress)
          if (!admin && !member.isPublic && member.address !== signerAddress) return null
          const priceOf = (symbol: string) => sheetPrices.find((t) => t.symbol === symbol)?.value ?? null
          const positionOf = (symbol: string, units: number) => {
            const price = priceOf(symbol)
            return { price, symbol, units, value: price === null ? 0 : units * price }
          }
          const positions = [
            positionOf('FSOL', member.fsol),
            positionOf('FiMs', member.fims),
            positionOf('FLiP', member.flip),
          ].filter((p) => p.units !== 0)
          const profit = member.profitValue
          return {
            donated: null,
            durationDays: null,
            grossDeposits: null,
            invested: member.invested,
            positions,
            profit,
            profitRatio:
              member.invested !== null && member.invested > 0 && profit !== null ? profit / member.invested : null,
            total: member.total,
            yearlyRate: member.yearlyYield,
          }
        }),
    )
  })

export const handlePrices = ({
  urlParams,
}: {
  urlParams: { limit?: number | undefined; offset?: number | undefined; token?: string | undefined }
}) => {
  const { limit, offset } = pageParams(urlParams)
  return withDegraded(
    withDb((db) =>
      db
        .select()
        .from(prices)
        .where(urlParams.token ? eq(prices.token, urlParams.token) : undefined)
        .orderBy(asc(prices.date), asc(prices.token))
        .limit(limit)
        .offset(offset),
    ),
    // Sheet fallback: the Price tab mirrors the same series the database
    // holds, public data with no visibility rule.
    () => Effect.promise(async () => (await sheetPrices(urlParams.token)).slice(offset, offset + limit)),
  )
}

export const handleDashboard = () =>
  withDegraded(
    withDb((db) => db.select().from(dashboardMetrics).orderBy(asc(dashboardMetrics.label))),
    // Sheet fallback: the Dashboard tab the metrics were migrated from —
    // public community data, no visibility rule.
    () => Effect.promise(async () => sheetDashboard()),
  )

// Public aggregate: member token circulation (FSOL / FiMs / FLiP) — the
// ledger replacement for the sheet's FiMsData counts the Dashboard reads.
export const handleCirculation = () => withDb((db) => memberCirculation(db))
