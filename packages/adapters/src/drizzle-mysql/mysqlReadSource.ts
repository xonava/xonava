import { sql } from "drizzle-orm"
import type { DatasourceCapabilities, SourceLagPort, SourceLagReading } from "@xonava/core/persistence"
import { assertIoActive, type IoContext } from "@xonava/core/operation"
import type { MySqlDatabaseLike } from "./drizzleRepository"
import { cacheLagProbe, type LagProbeCacheOptions } from "../drizzle-shared/lagProbeCache"
export type { LagProbeCacheOptions } from "../drizzle-shared/lagProbeCache"

function rowsOf(result: unknown): Record<string, unknown>[] {
  const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result
  return Array.isArray(rows) ? rows as Record<string, unknown>[] : []
}
const pick = (row: Record<string, unknown>, ...names: string[]): unknown => names.map(name => row[name]).find(value => value !== undefined)

/**
 * Reports how far the MySQL replica behind `db` trails its source: `Seconds_Behind_Source` of `SHOW REPLICA STATUS` (`SHOW SLAVE
 * STATUS` on servers before 8.0.22), in milliseconds. It reports `unknown` when the server is not a replica, when either replication
 * thread is not running, or when the server reports NULL: a detached replica serves stale rows forever, so it must prove nothing.
 * Seconds granularity: a lag below one second reads as zero.
 * `lagProbeTtlMs` shares one probe between the reads inside that window (default 0: a probe per read); see LagProbeCacheOptions.
 */
export function createMySqlReplicationLagPort(db: Pick<MySqlDatabaseLike, "execute">, clock: () => number = Date.now, options: LagProbeCacheOptions = {}): SourceLagPort {
  const run = (statement: string): Promise<unknown> => (db as unknown as { execute(query: unknown): Promise<unknown> }).execute(sql.raw(statement))
  return cacheLagProbe(Object.freeze({
    async readLag(io?: IoContext): Promise<SourceLagReading> {
      assertIoActive(io, { now: () => new Date(clock()) })
      let result: unknown
      try { result = await run("SHOW REPLICA STATUS") } catch { result = await run("SHOW SLAVE STATUS") }
      const row = rowsOf(result)[0]
      if (row === undefined) return { kind: "unknown" }
      const running = pick(row, "Replica_IO_Running", "Slave_IO_Running") === "Yes" && pick(row, "Replica_SQL_Running", "Slave_SQL_Running") === "Yes"
      const seconds = pick(row, "Seconds_Behind_Source", "Seconds_Behind_Master")
      const lagMs = seconds === null || seconds === undefined ? Number.NaN : Number(seconds) * 1000
      return running && Number.isFinite(lagMs) && lagMs >= 0 ? { kind: "lag", lagMs, observedAtMs: clock() } : { kind: "unknown" }
    },
  }), options, clock)
}

/**
 * What a MySQL primary proves, for a `TrustedPersistenceRouter` binding: every class, `transaction` included. Pass
 * `{ replica: true }` for a read replica: only `eventual` and `bounded-stale`, read-only.
 */
export function mySqlDatasourceCapabilities(options: { readonly replica?: boolean } = {}): DatasourceCapabilities {
  return options.replica === true
    ? { readConsistency: ["eventual", "bounded-stale"], topology: "replica", writable: false, localTransactions: false }
    : { readConsistency: ["strong", "session", "eventual", "bounded-stale", "transaction"], topology: "primary", writable: true, localTransactions: true }
}
