// Leveraged FSOL/FLiP redeem — member-facing pipeline. Mirrors the wrapped
// EURF/USDF state machine (wrapped_claims is product-agnostic) with three
// deliberate simplifications:
//
//   1. Fixed 1:1 ratio in units of underlying — no price oracle in the
//      conversion path, no conversion fee, no NAV-lag circuit breakers. The
//      tokens ARE the collateral claim.
//   2. The tontine carve is enforced in custody at settlement: exact ledger
//      cost basis, deducted in product units, routed to the tontine wallet
//      inside the settlement transaction. There is no way to redeem around it.
//   3. Liquidity is the collateral float — positions are leveraged, so a
//      shortfall queues as 'awaiting_liquidity' and the keeper unwinds
//      positions to settle (see leveraged/settle-queued.ts).
import { HttpServerRequest } from '@effect/platform'
import { address as solAddress } from '@solana/kit'
import { and, eq, inArray, like, sql } from 'drizzle-orm'
import { Effect, type Schema } from 'effect'
import { custodialAddress } from '../../../custodial.js'
import { tokens, transactions, users, wrappedClaims } from '../../../db/schema.js'
import { withDb, withTransaction } from '../../../db/service.js'
import { LEVERAGED_PRODUCTS, type LeveragedProduct } from '../../../leveraged/config.js'
import {
  leveragedCostBasisEur,
  leveragedProductForMint,
  redeemLiquidityDecision,
  redeemSplit,
} from '../../../leveraged/redeem-core.js'
import { leveragedCollateralFloat, settleLeveragedRedeem } from '../../../leveraged/settle.js'
import { requireNotDemo, verifyWalletRequest } from '../../../services/auth/service.js'
import { fetchDonationTransaction } from '../../../solana-rpc.js'
import { formatTokenUnits } from '../../../solana-util.js'
import { BadRequest, CustodialUnavailable, type WrappedTxBody } from '../api.js'
import { addressLinkedToUser, insertFailed, PRICE_STALE_MS, requireMember } from '../helpers.js'

// Rolling-24h caps in product units — same blast-radius bound as the wrapped
// pipeline, leveraged-specific knobs.
function leveragedDailyCap(scope: 'global' | 'member'): number {
  const raw = process.env[scope === 'member' ? 'FIMS_LEVERAGE_MEMBER_DAILY_UNITS' : 'FIMS_LEVERAGE_GLOBAL_DAILY_UNITS']
  const fallback = scope === 'member' ? 10_000 : 50_000
  if (raw === undefined || raw === '') return fallback
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`FIMS_LEVERAGE caps malformed: ${raw}`)
  return parsed
}

// Tontine rate — mirrored from packages/feature-fims/src/fims-fee-config.ts.
// The 10% floor is validated community policy.
const TONTINE_RATE = 0.1

export const handleLeveragedRedeem = ({ payload }: { payload: Schema.Schema.Type<typeof WrappedTxBody> }) =>
  Effect.gen(function* () {
    const signature = payload.signature
    const request = yield* HttpServerRequest.HttpServerRequest
    const signer = yield* verifyWalletRequest(request)
    yield* requireNotDemo(signer)
    const member = yield* requireMember(signer)

    // Idempotency — same scoped-suffix rule as the wrapped pipeline.
    const existing = yield* withDb((db) =>
      db
        .select()
        .from(transactions)
        .where(and(like(transactions.signature, `${signature}:%`), eq(transactions.userId, member.id))),
    )
    if (existing.length) return { custodialSignature: '', transactions: existing }

    const custody = yield* Effect.tryPromise({
      catch: (error) => {
        console.error('custodial wallet unavailable', error)
        return new CustodialUnavailable({ reason: 'custodial wallet is not configured' })
      },
      try: () => custodialAddress(),
    })
    const tx = yield* Effect.tryPromise({
      catch: () => new BadRequest({ reason: 'cannot fetch transaction from the RPC' }),
      try: () => fetchDonationTransaction(signature, `${custody}`, 'finalized'),
    })
    if (!tx) return yield* Effect.fail(new BadRequest({ reason: 'transaction not found, failed, or not finalized' }))

    const matches = tx.deltas
      .map((delta) => ({ delta, product: leveragedProductForMint(delta.mint) }))
      .filter((entry) => entry.product != null && entry.delta.payerSourced)
    if (!matches.length)
      return yield* Effect.fail(new BadRequest({ reason: 'transaction did not return FSOL or FLiP to custody' }))
    const payerRows = yield* withDb((db) =>
      db.select({ id: users.id }).from(users).where(addressLinkedToUser(tx.payer)),
    )
    if (payerRows[0]?.id !== member.id)
      return yield* Effect.fail(new BadRequest({ reason: 'transaction sender is not linked to your member account' }))

    // Prepare each leg: product units are 9-decimal on both mints.
    const prepared: {
      priceEur: number
      product: LeveragedProduct
      productRaw: bigint
      symbol: 'FLiP' | 'FSOL'
    }[] = []
    for (const { delta, product } of matches) {
      const config = LEVERAGED_PRODUCTS[product as LeveragedProduct]
      // The carve needs the CURRENT proxy price — settlement is blocked on a
      // stale feed rather than carving a wrong share. This is the only use
      // of price in the pipeline: the conversion itself is fixed 1:1.
      const tokenRows = yield* withDb((db) =>
        db
          .select({ updatedAt: tokens.updatedAt, value: tokens.value })
          .from(tokens)
          .where(eq(tokens.symbol, config.symbol)),
      )
      const tokenRow = tokenRows[0]
      const priceEur = tokenRow?.value ?? 0
      if (!(priceEur > 0) || !tokenRow)
        return yield* Effect.fail(
          new CustodialUnavailable({ reason: `${config.symbol} price index is not configured` }),
        )
      if (Date.now() - tokenRow.updatedAt.getTime() > PRICE_STALE_MS)
        return yield* Effect.fail(
          new CustodialUnavailable({ reason: `stale price for ${config.symbol}: ${tokenRow.updatedAt.toISOString()}` }),
        )
      prepared.push({
        priceEur,
        product: product as LeveragedProduct,
        productRaw: delta.rawAmount,
        symbol: config.symbol,
      })
    }

    // Cost basis per symbol — exact ledger aggregation, one query per leg.
    const basisBySymbol = new Map<string, null | number>()
    for (const row of prepared) {
      if (basisBySymbol.has(row.symbol)) continue
      const rows = yield* withDb((db) =>
        db
          .select({
            amount: transactions.amount,
            donationAmount: transactions.donationAmount,
            movement: transactions.movement,
            type: transactions.type,
          })
          .from(transactions)
          .where(and(eq(transactions.userId, member.id), eq(transactions.token, row.symbol))),
      )
      basisBySymbol.set(row.symbol, leveragedCostBasisEur(rows))
    }

    // Liquidity snapshot outside the member lock — same rationale as wrapped.
    const liquidity = new Map<LeveragedProduct, bigint>()
    for (const product of new Set(prepared.map((row) => row.product))) {
      liquidity.set(
        product,
        yield* Effect.tryPromise({
          catch: () => new CustodialUnavailable({ reason: 'custodial liquidity check failed' }),
          try: () => leveragedCollateralFloat(product),
        }),
      )
    }

    // Claim state machine — same states and concurrency rules as wrapped.
    const claimOutcome = yield* withTransaction(async (dbTx) => {
      await dbTx.execute(sql`SELECT id FROM users WHERE id = ${member.id} FOR UPDATE`)
      const mints = prepared.map((row) => LEVERAGED_PRODUCTS[row.product].mint)
      const existingClaims = await dbTx
        .select()
        .from(wrappedClaims)
        .where(and(eq(wrappedClaims.signature, signature), inArray(wrappedClaims.mint, mints)))
      const byMint = new Map(existingClaims.map((claim) => [claim.mint, claim]))
      if (existingClaims.some((claim) => claim.state === 'claimed')) return { inFlight: true } as const
      const replay = prepared.filter((row) => byMint.get(LEVERAGED_PRODUCTS[row.product].mint)?.state === 'minted')
      const pending = prepared.filter(
        (row) => byMint.get(LEVERAGED_PRODUCTS[row.product].mint)?.state === 'awaiting_liquidity',
      )
      const fresh = prepared.filter((row) => !byMint.has(LEVERAGED_PRODUCTS[row.product].mint))

      // Rolling caps gate NEW legs only — same UNION pattern as wrapped.
      const symbols = fresh.map((row) => row.symbol)
      if (symbols.length) {
        const memberUnits = (
          await dbTx.execute(
            sql`SELECT COALESCE(SUM(units), 0)::float AS units FROM (
              SELECT ABS(amount)::float AS units FROM transactions WHERE user_id = ${member.id} AND ${inArray(transactions.token, symbols)} AND type IN ('deposit', 'withdrawal') AND date >= NOW() - INTERVAL '24 hours'
              UNION ALL
              SELECT ABS(product_units)::float AS units FROM wrapped_claims WHERE user_id = ${member.id} AND state IN ('awaiting_liquidity', 'claimed', 'minted') AND updated_at >= NOW() - INTERVAL '24 hours'
            ) window_units`,
          )
        ).rows as { units: number }[]
        const globalUnits = (
          await dbTx.execute(
            sql`SELECT COALESCE(SUM(units), 0)::float AS units FROM (
              SELECT ABS(amount)::float AS units FROM transactions WHERE ${inArray(transactions.token, symbols)} AND type IN ('deposit', 'withdrawal') AND date >= NOW() - INTERVAL '24 hours'
              UNION ALL
              SELECT ABS(product_units)::float AS units FROM wrapped_claims WHERE state IN ('awaiting_liquidity', 'claimed', 'minted') AND updated_at >= NOW() - INTERVAL '24 hours'
            ) window_units`,
          )
        ).rows as { units: number }[]
        const requested = fresh.reduce((sum, row) => sum + Number(row.productRaw) / 1e9, 0)
        if (Number(memberUnits[0]?.units ?? 0) + requested > leveragedDailyCap('member'))
          return { limited: 'member daily leveraged limit exceeded' } as const
        if (Number(globalUnits[0]?.units ?? 0) + requested > leveragedDailyCap('global'))
          return { limited: 'global daily leveraged limit exceeded' } as const
      }

      // Liquidity gate per product — claims on short products queue.
      let freshToClaim = fresh
      const executable = [...fresh, ...pending]
      if (executable.length) {
        const shortProducts = new Set<LeveragedProduct>()
        for (const row of executable) {
          const split = redeemSplit({
            basisEur: basisBySymbol.get(row.symbol) ?? null,
            priceEur: row.priceEur,
            product: row.product,
            productRaw: row.productRaw,
            tontineRate: TONTINE_RATE,
          })
          if (redeemLiquidityDecision(split.collateralRaw, liquidity.get(row.product) ?? 0n) === 'queue') {
            shortProducts.add(row.product)
          }
        }
        // One product short must not delay the other — but a member with
        // several legs on the SAME short product shares the float in claim
        // order, which the simplified whole-or-nothing rule approximates.
        if (shortProducts.size) {
          for (const row of fresh.filter((entry) => shortProducts.has(entry.product))) {
            await dbTx
              .insert(wrappedClaims)
              .values({
                mint: LEVERAGED_PRODUCTS[row.product].mint,
                productUnits: formatTokenUnits(row.productRaw, 9),
                signature,
                state: 'awaiting_liquidity',
                userId: member.id,
              })
              .onConflictDoNothing()
          }
          freshToClaim = fresh.filter((entry) => !shortProducts.has(entry.product))
          if (!freshToClaim.length && !replay.length) {
            return { queued: [...shortProducts].join(', ') } as const
          }
        }
      }

      for (const row of freshToClaim) {
        await dbTx.insert(wrappedClaims).values({
          mint: LEVERAGED_PRODUCTS[row.product].mint,
          productUnits: formatTokenUnits(row.productRaw, 9),
          signature,
          state: 'claimed',
          userId: member.id,
        })
      }
      return { fresh: freshToClaim, replay } as const
    })
    if ('inFlight' in claimOutcome)
      return yield* Effect.fail(
        new BadRequest({ reason: 'this transfer is already being processed — retry in a minute' }),
      )
    if ('limited' in claimOutcome) return yield* Effect.fail(new BadRequest({ reason: claimOutcome.limited }))
    if ('queued' in claimOutcome)
      return yield* Effect.fail(
        new CustodialUnavailable({
          reason: `${claimOutcome.queued} redeem queued — the keeper unwinds positions to provision collateral and it will settle automatically`,
        }),
      )

    const { fresh, replay } = claimOutcome
    if (!fresh.length && !replay.length) {
      const rows = yield* withDb((db) =>
        db
          .select()
          .from(transactions)
          .where(and(like(transactions.signature, `${signature}:%`), eq(transactions.userId, member.id))),
      )
      return { custodialSignature: '', transactions: rows }
    }

    // Settle each leg on-chain: burn net-of-carve + carve to tontine +
    // collateral 1:1 to the member, one custodial transaction per leg.
    const minted: ({ custodialSignature?: string | undefined } & (typeof fresh)[number])[] = [...replay]
    for (const row of fresh) {
      const split = redeemSplit({
        basisEur: basisBySymbol.get(row.symbol) ?? null,
        priceEur: row.priceEur,
        product: row.product,
        productRaw: row.productRaw,
        tontineRate: TONTINE_RATE,
      })
      const custodialSignature = yield* Effect.tryPromise({
        catch: (error) => {
          console.error('leveraged redeem settlement failed', error)
          return new CustodialUnavailable({
            reason: 'custodial redeem failed — the backing is safe; retry in a few minutes',
          })
        },
        try: () => settleLeveragedRedeem({ owner: solAddress(tx.payer), product: row.product, split }),
      })
      const mintedTransition = yield* withDb((db) =>
        db
          .update(wrappedClaims)
          .set({ custodialSignature, state: 'minted', updatedAt: new Date() })
          .where(
            and(
              eq(wrappedClaims.signature, signature),
              eq(wrappedClaims.mint, LEVERAGED_PRODUCTS[row.product].mint),
              eq(wrappedClaims.state, 'claimed'),
            ),
          )
          .returning({ mint: wrappedClaims.mint }),
      )
      if (!mintedTransition.length) {
        console.error(
          `leveraged claim ${signature}:${LEVERAGED_PRODUCTS[row.product].mint} moved unexpectedly after settlement`,
        )
        continue
      }
      minted.push({ ...row, custodialSignature })
    }

    // Ledger rows + terminal state — one transaction per leg, same
    // recorded-first concurrency rule as wrapped. The carve rides the row as
    // donation_amount with donation_target='tontine': the member's outflow
    // carries its tontine share in kind, exactly like any outgoing operation.
    const rows = []
    let custodialSignature = minted[0]?.custodialSignature ?? ''
    for (const row of minted) {
      const split = redeemSplit({
        basisEur: basisBySymbol.get(row.symbol) ?? null,
        priceEur: row.priceEur,
        product: row.product,
        productRaw: row.productRaw,
        tontineRate: TONTINE_RATE,
      })
      const productAmount = Number(row.productRaw) / 1e9
      const carveAmount = Number(split.carveRaw) / 1e9
      const movement = row.priceEur * productAmount
      const inserted = yield* withTransaction(async (dbTx) => {
        const recorded = await dbTx
          .update(wrappedClaims)
          .set({ state: 'recorded', updatedAt: new Date() })
          .where(
            and(
              eq(wrappedClaims.signature, signature),
              eq(wrappedClaims.mint, LEVERAGED_PRODUCTS[row.product].mint),
              eq(wrappedClaims.state, 'minted'),
            ),
          )
          .returning({ mint: wrappedClaims.mint })
        if (!recorded.length) return []
        return await dbTx
          .insert(transactions)
          .values({
            address: tx.payer,
            // amount = the BURNED units (the redemption proper); the carve
            // rides as donation_amount ON TOP, so |amount| + donation equals
            // the total units the member sent — the exact convention every
            // carve-carrying outflow row follows.
            amount: formatTokenUnits(-split.burnRaw, 9),
            cost: movement,
            date: tx.blockTime ?? new Date(),
            donationAmount: carveAmount > 0 ? formatTokenUnits(split.carveRaw, 9) : null,
            donationTarget: carveAmount > 0 ? ('tontine' as const) : null,
            movement: -movement,
            signature: `${signature}:${LEVERAGED_PRODUCTS[row.product].mint}`,
            token: row.symbol,
            type: 'withdrawal' as const,
            userId: member.id,
          })
          .returning()
      })
      custodialSignature = row.custodialSignature ?? custodialSignature
      rows.push(...inserted)
    }
    if (!rows.length) {
      const existingRows = yield* withDb((db) =>
        db
          .select()
          .from(transactions)
          .where(and(like(transactions.signature, `${signature}:%`), eq(transactions.userId, member.id))),
      )
      if (existingRows.length) return { custodialSignature, transactions: existingRows }
      return yield* Effect.fail(insertFailed())
    }
    return { custodialSignature, transactions: rows }
  })
