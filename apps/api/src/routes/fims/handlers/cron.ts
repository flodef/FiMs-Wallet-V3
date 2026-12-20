import { HttpServerRequest } from '@effect/platform'
import { Effect } from 'effect'
import { custodialAddress, custodialBackingStatus, custodialSweep } from '../../../custodial.js'
import { tokens } from '../../../db/schema.js'
import { DatabaseError, DatabaseService } from '../../../db/service.js'
import { custodyTokenBalance } from '../../../leveraged/execute.js'
import { keeperPass } from '../../../leveraged/keeper.js'
import { fetchKaminoUsdg, fetchLendPositions } from '../../../leveraged/positions.js'
import { leveragedStatus } from '../../../leveraged/status.js'
import { fetchVaultParams } from '../../../leveraged/vaults.js'
import { syncUserHistoric } from '../../../member-stats.js'
import { syncPrices } from '../../../price-sync.js'
import { AuthUnauthorized } from '../../../services/auth/service.js'
import { cronAuthorized, runStrategyPass, strategyHealth } from '../../../strategy-delegate.js'
import { syncTokenPrices } from '../../../token-price-sync.js'
import { reconcileTontineDonations } from '../../../tontine-reconcile.js'
import { processQueuedRedeems } from '../../../wrapped-reconcile.js'
import { ChainUnavailable } from '../api.js'

export const handleStrategyStatus = () =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (!cronAuthorized(request.headers['x-strategy-secret'] ?? null)) {
      return yield* Effect.fail(new AuthUnauthorized({ reason: 'invalid x-strategy-secret' }))
    }
    const { db } = yield* DatabaseService
    const health = yield* Effect.tryPromise({
      catch: (cause) => new DatabaseError({ cause }),
      try: () => strategyHealth(db),
    })
    // 503 (not 200-with-issues) so the uptime monitor fires on any
    // problem: stale pending deposits, failed ops, delegate broke.
    if (!health.healthy) {
      return yield* Effect.fail(new ChainUnavailable({ reason: health.issues.join('; ') }))
    }
    return health
  })

export const handleStrategyDelegateRun = () =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (!cronAuthorized(request.headers['x-strategy-secret'] ?? null)) {
      return yield* Effect.fail(new AuthUnauthorized({ reason: 'invalid x-strategy-secret' }))
    }
    const { db } = yield* DatabaseService
    const report = yield* Effect.tryPromise({
      catch: (cause) =>
        new ChainUnavailable({ reason: cause instanceof Error ? cause.message : 'delegate pass failed' }),
      try: () => runStrategyPass(db),
    })
    // Piggyback the tontine reconcile on the same cron tick: the pot
    // sees so few transactions that one scan a minute is plenty, and
    // carving sends no longer depend on the client reporting them.
    // Best-effort — a reconcile hiccup must not fail the keeper pass.
    yield* Effect.tryPromise({
      catch: () => new ChainUnavailable({ reason: 'reconcile failed' }),
      try: () => reconcileTontineDonations(db),
    }).pipe(Effect.catchAll((error) => Effect.logWarning('tontine reconcile failed', error)))
    // Settle queued redeems on the same tick — a member whose withdrawal
    // found no float gets paid as soon as liquidity is topped up.
    yield* Effect.tryPromise({
      catch: () => new ChainUnavailable({ reason: 'queued redeem failed' }),
      try: () => processQueuedRedeems(db),
    }).pipe(Effect.catchAll((error) => Effect.logWarning('queued redeem settle failed', error)))
    // Price history for the community perf/real-rate — throttled to twice
    // a day inside syncPrices. Best-effort, like the reconcile above.
    yield* Effect.tryPromise({
      catch: (cause) => new ChainUnavailable({ reason: cause instanceof Error ? cause.message : 'price sync failed' }),
      try: () => syncPrices(db),
    }).pipe(Effect.catchAll((error) => Effect.logWarning('price sync failed', error)))
    // Live token valuations used by conversions and wrapped products —
    // throttled to the 5-minute cron cadence inside syncTokenPrices. A feed
    // failure must never fail the keeper pass.
    yield* Effect.tryPromise({
      catch: (cause) =>
        new ChainUnavailable({ reason: cause instanceof Error ? cause.message : 'token price sync failed' }),
      try: () => syncTokenPrices(db),
    }).pipe(
      Effect.tap((result) => {
        const skipped = result.skipped.filter((reason) => reason !== 'throttled')
        return skipped.length > 0 ? Effect.logWarning(`token price sync skipped: ${skipped.join('; ')}`) : Effect.void
      }),
      Effect.catchAll((error) => Effect.logWarning('token price sync failed', error)),
    )
    // Rebuild the per-member monthly history from the ledger + price feed —
    // the external ETL that fed user_historic died; this keeps the perf
    // chart fresh and lets the freshness monitor mean something again.
    yield* Effect.tryPromise({
      catch: (cause) =>
        new ChainUnavailable({ reason: cause instanceof Error ? cause.message : 'user historic sync failed' }),
      try: () => syncUserHistoric(db),
    }).pipe(Effect.catchAll((error) => Effect.logWarning('user historic sync failed', error)))
    // Surface per-deposit failures as 503 so cron-job.org alerts —
    // the full detail stays in the strategy_ops table.
    const failed = report.deposits.filter((d) => d.error)
    if (failed.length > 0) {
      return yield* Effect.fail(
        new ChainUnavailable({ reason: failed.map((d) => `${d.member}: ${d.error}`).join('; ') }),
      )
    }
    return report
  })

export const handleCustodialBackingStatus = () =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (!cronAuthorized(request.headers['x-strategy-secret'] ?? null)) {
      return yield* Effect.fail(new AuthUnauthorized({ reason: 'invalid x-strategy-secret' }))
    }
    const { db } = yield* DatabaseService
    const rows = yield* Effect.tryPromise({
      catch: (cause) =>
        new ChainUnavailable({ reason: cause instanceof Error ? cause.message : 'backing status failed' }),
      try: async () => {
        const tokenRows = await db.select().from(tokens)
        const prices = Object.fromEntries(
          tokenRows.filter((row) => row.value !== null).map((row) => [row.symbol, row.value as number]),
        )
        return custodialBackingStatus(prices)
      },
    })
    const unbacked = rows.filter((row) => !row.healthy)
    if (unbacked.length > 0) {
      return yield* Effect.fail(
        new ChainUnavailable({
          reason: `unbacked supply: ${unbacked.map((row) => row.product).join(', ')}`,
        }),
      )
    }
    return { products: rows }
  })

export const handleCustodialSweep = () =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (!cronAuthorized(request.headers['x-strategy-secret'] ?? null)) {
      return yield* Effect.fail(new AuthUnauthorized({ reason: 'invalid x-strategy-secret' }))
    }
    const report = yield* Effect.tryPromise({
      catch: (cause) => new ChainUnavailable({ reason: cause instanceof Error ? cause.message : 'sweep failed' }),
      try: async () => {
        const out = []
        for (const product of ['fims-eur', 'fims-usd'] as const) {
          out.push(await custodialSweep(product))
        }
        return out
      },
    })
    return report.map((row) => ({
      product: row.product,
      signature: row.signature,
      swept: row.swept.toString(),
    }))
  })

// Leveraged-loop monitor — DB-free on purpose: positions/indexer/chain reads
// only, so the 5-minute cron-job.org watchdog never wakes Neon. 503 when
// unhealthy so the job's failure alert fires.
export const handleLeveragedStatus = () =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (!cronAuthorized(request.headers['x-strategy-secret'] ?? null)) {
      return yield* Effect.fail(new AuthUnauthorized({ reason: 'invalid x-strategy-secret' }))
    }
    const report = yield* Effect.tryPromise({
      catch: (cause) =>
        new ChainUnavailable({ reason: cause instanceof Error ? cause.message : 'leveraged status failed' }),
      try: async () => {
        const owner = await custodialAddress()
        return await leveragedStatus(owner)
      },
    })
    if (!report.healthy) {
      return yield* Effect.fail(
        new ChainUnavailable({ reason: `leveraged loop unhealthy: ${report.issues.join('; ')}` }),
      )
    }
    return report
  })

// One leveraged keeper pass — shadow unless FIMS_LEVERAGE_EXECUTE=1. Reports
// per-position step completion so cron-job.org failure alerts can watch the
// error field. DB-free by design like the status endpoint.
export const handleLeveragedKeeperRun = () =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (!cronAuthorized(request.headers['x-strategy-secret'] ?? null)) {
      return yield* Effect.fail(new AuthUnauthorized({ reason: 'invalid x-strategy-secret' }))
    }
    const report = yield* Effect.tryPromise({
      catch: (cause) => new ChainUnavailable({ reason: cause instanceof Error ? cause.message : 'keeper run failed' }),
      try: async () => {
        const owner = `${await custodialAddress()}`
        return await keeperPass(owner, {
          custodyDebtBalance: async (mint) => custodyTokenBalance(mint, owner),
          kamino: fetchKaminoUsdg,
          positions: fetchLendPositions,
          vaultParams: fetchVaultParams,
        })
      },
    })
    return {
      acted: report.acted,
      executionEnabled: report.executionEnabled,
      harvest: {
        configured: report.harvest.configured,
        execution: report.harvest.execution,
        skipped: report.harvest.skipped,
        sweepUsd: report.harvest.sweepUsd,
      },
      runs: report.outcomes.map((outcome) => ({
        amountUsd: outcome.decision.amountUsd,
        decision: outcome.decision.kind,
        error:
          outcome.execution?.results.find((result) => result.error !== null)?.error ??
          (outcome.execution && !outcome.execution.completed ? 'incomplete' : null),
        positionId: outcome.positionId,
        product: outcome.product,
        signatures: (outcome.execution?.results ?? [])
          .map((result) => result.signature)
          .filter((signature): signature is string => signature !== null),
        stepsCompleted: (outcome.execution?.results ?? []).filter((result) => result.error === null).length,
        stepsTotal: outcome.plan?.steps.length ?? 0,
        vaultId: outcome.vaultId,
      })),
      skipped: report.skipped,
    }
  })
