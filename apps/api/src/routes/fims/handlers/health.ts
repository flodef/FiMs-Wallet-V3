import { sql } from 'drizzle-orm'
import { Effect } from 'effect'
import { withDb } from '../../../db/service.js'
import { cachedProbeResult, isInfraDbError, noteProbeResult } from '../../../degraded.js'

// First degraded detection time — process memory only, so worst case a
// serverless cold start re-probes once; that is exactly what the probe is for.
let degradedSince: string | null = null

export const handleHealth = () =>
  Effect.gen(function* () {
    const cached = cachedProbeResult()
    if (cached) return { degraded: cached.degraded, since: cached.degraded ? degradedSince : null }
    const probe = yield* withDb((db) => db.execute(sql`select 1`)).pipe(
      Effect.map(() => false as boolean),
      Effect.catchIf(
        (error) => isInfraDbError((error as { cause?: unknown }).cause),
        () => Effect.succeed(true as boolean),
      ),
      // A non-infrastructure database error is a bug, not an outage: the
      // probe reports healthy rather than cry wolf, and the error surfaces
      // on the endpoints that actually hit it.
      Effect.catchAll(() => Effect.succeed(false as boolean)),
    )
    noteProbeResult(probe)
    if (probe && !degradedSince) degradedSince = new Date().toISOString()
    if (!probe) degradedSince = null
    return { degraded: probe, since: probe ? degradedSince : null }
  })
