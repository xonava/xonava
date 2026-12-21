import { sql } from "drizzle-orm"
import type { DatasourceCapabilities, SourceLagPort, SourceLagReading } from "@xonava/core/persistence"
import { assertIoActive, type IoContext } from "@xonava/core/operation"
import type { PgDatabaseLike } from "./pgSession"
import { cacheLagProbe, type LagProbeCacheOptions } from "../drizzle-shared/lagProbeCache"
export type { LagProbeCacheOptions } from "../drizzle-shared/lagProbeCache"

function rowsOf(result: unknown): Record<string, unknown>[] {
  const rows = Array.isArray(result) ? result : (result as { rows?: unknown } | null)?.rows
  return Array.isArray(rows) ? rows as Record<string, unknown>[] : []
}

/**
 * Reports how far the PostgreSQL server behind `db` trails its primary, measured on the server: milliseconds since the last
 * replayed transaction (`pg_last_xact_replay_timestamp`). A primary (not in recovery) reports zero. A replica that has replayed
 * nothing reports `unknown`. An idle replica's figure grows although it is caught up: that over-reports the lag, never under-reports it.
 * `lagProbeTtlMs` shares one probe between the reads inside that window (default 0: a probe per read); see LagProbeCacheOptions.
 */
export function createPgReplicationLagPort(db: Pick<PgDatabaseLike, "execute">, clock: () => number = Date.now, options: LagProbeCacheOptions = {}): SourceLagPort {
  return cacheLagProbe(Object.freeze({
    async readLag(io?: IoContext): Promise<SourceLagReading> {
      assertIoActive(io, { now: () => new Date(clock()) })
      const result = await db.execute(sql`select case when pg_is_in_recovery() then extract(epoch from (clock_timestamp() - pg_last_xact_replay_timestamp())) * 1000 else 0 end as lag_ms`)
      const value = rowsOf(result)[0]?.lag_ms
      const lagMs = value === null || value === undefined ? Number.NaN : Number(value)
      return Number.isFinite(lagMs) && lagMs >= 0 ? { kind: "lag", lagMs, observedAtMs: clock() } : { kind: "unknown" }
    },
  }), options, clock)
}

/**
 * What a PostgreSQL primary proves, for a `TrustedPersistenceRouter` binding: every class, `transaction` included (the adapter
 * runs interactive transactions). Pass `{ replica: true }` for a read replica: only `eventual` and `bounded-stale`, read-only.
 */
export function pgDatasourceCapabilities(options: { readonly replica?: boolean } = {}): DatasourceCapabilities {
  return options.replica === true
    ? { readConsistency: ["eventual", "bounded-stale"], topology: "replica", writable: false, localTransactions: false }
    : { readConsistency: ["strong", "session", "eventual", "bounded-stale", "transaction"], topology: "primary", writable: true, localTransactions: true }
}
