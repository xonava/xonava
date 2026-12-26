import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { notHeld, pgHoldTables } from "../drizzle-shared/holdGuard"
import { pruneCountOf, type PruneCount, type PruneCountRequest } from "@xonava/core/operation"
import { pgSchemaName } from "./pgSchemaName"
import type { ExecutionScopeId } from "@xonava/core/domain"
import { validateSequencePrune, type SequencePruneRequest, type SequencePruneResult, type SequenceRetentionPort, type SequenceStore } from "@xonava/core/sequence"
import type { PgTemporalClient } from "./drizzleTemporalHistoryStore.js"
export class DrizzlePgSequenceStore implements SequenceStore, SequenceRetentionPort {
  constructor(private readonly db: PgTemporalClient, private readonly schema = "public") { pgSchemaName(schema) }
  async next(scopeId: ExecutionScopeId, name: string, period: string): Promise<number> { const result = await this.db.query(`INSERT INTO ${this.schema}.sequences(scope_id,name,period,value) VALUES($1,$2,$3,1) ON CONFLICT(scope_id,name,period) DO UPDATE SET value=${this.schema}.sequences.value+1 RETURNING value`, [scopeId, name, period]); const value = Number(result.rows[0]?.value); if (!Number.isSafeInteger(value) || value < 1) throw new Error("PostgreSQL sequence allocation failed"); return value }
  /**
   * Deletes up to `limit` counter rows of `name` whose period sorts before `beforePeriod`. The periods of one sequence are fixed width (digits and hyphens at fixed
   * positions), so the column's own collation orders them like byte order and `(name, period)` serves the range.
   */
  /** Dry run: how many counter rows `prune` would select now (this name, earlier periods), at most `cap`; reads only. */
  async countPrunable(request: SequencePruneRequest & PruneCountRequest): Promise<PruneCount> {
    const { name, beforePeriod } = validateSequencePrune(request)
    const result = await this.db.query(`SELECT count(*)::int AS n FROM (SELECT 1 FROM ${this.schema}.sequences WHERE name = $1 AND period < $2 AND ${notHeld(pgHoldTables(this.schema), { scope: `${this.schema}.sequences.scope_id` })} LIMIT $3) AS selected`, [name, beforePeriod, request.cap])
    return pruneCountOf(Number(result.rows[0]?.n), request.cap)
  }
  async prune(request: SequencePruneRequest): Promise<SequencePruneResult> {
    const { name, beforePeriod, limit } = validateSequencePrune(request)
    const sequences = `${this.schema}.sequences`
    const result = await this.db.query(`WITH gone AS (DELETE FROM ${sequences} WHERE (scope_id, name, period) IN (SELECT scope_id, name, period FROM ${sequences} WHERE name = $1 AND period < $2 AND ${notHeld(pgHoldTables(this.schema), { scope: `${sequences}.scope_id` })} LIMIT $3) RETURNING 1) SELECT count(*)::int AS deleted FROM gone`, [name, beforePeriod, limit])
    return { deleted: Number(result.rows[0]?.deleted ?? 0) }
  }

  static { explainMissingDomain(this.prototype, "postgres") }
}
/** DDL for this store in the given schema. */
export function postgresSequenceSchemaSql(schema = "public"): string {
  pgSchemaName(schema)
  return `CREATE TABLE IF NOT EXISTS ${schema}.sequences(scope_id text NOT NULL,name text NOT NULL,period text NOT NULL,value bigint NOT NULL CHECK(value>0),PRIMARY KEY(scope_id,name,period));`
}
/** @deprecated use postgresSequenceSchemaSql(schema); kept for the test fixture schema. */
export const POSTGRES_SEQUENCE_SCHEMA_SQL = postgresSequenceSchemaSql("framework_test")
