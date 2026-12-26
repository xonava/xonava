import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { notHeld, mysqlHoldTables } from "../drizzle-shared/holdGuard"
import { pruneCountOf, type PruneCount, type PruneCountRequest } from "@xonava/core/operation"
import type { NewTemporalRevision, TemporalHistoryStore, TemporalResource, TemporalRevision, TemporalRevisionPage, TemporalSnapshot } from "@xonava/core/temporal"
import { validateTemporalPrune, validateTemporalRevision, validateTemporalSnapshot } from "@xonava/core/temporal"
import type { TemporalPruneRequest, TemporalPruneResult, TemporalRetentionPort } from "@xonava/core/temporal"
import { ConflictError } from "@xonava/core/domain"
import { resolveMySqlTables, type MySqlTableOptions } from "./mysqlIdentifiers"
import { isMySqlDeadlock } from "./mysqlUtils"
export interface MySqlTemporalConnection { query(sql: string, values?: unknown[]): Promise<[unknown, unknown]>; beginTransaction?(): Promise<void>; commit?(): Promise<void>; rollback?(): Promise<void>; release?(): void }
export interface MySqlTemporalPool extends MySqlTemporalConnection { getConnection(): Promise<MySqlTemporalConnection> }
const rows = (value: unknown): Record<string, unknown>[] => value as Record<string, unknown>[]
const parse = <T>(value: unknown): T => typeof value === "string" ? JSON.parse(value) as T : value as T
function decode<T extends Readonly<Record<string, unknown>>>(row: Record<string, unknown>): TemporalRevision<T> { return validateTemporalRevision({ scopeId: String(row.scope_id) as TemporalResource["scopeId"], entityType: String(row.entity_type), entityId: String(row.entity_id), revision: Number(row.revision), occurredAt: new Date(row.occurred_at as string | Date), kind: row.kind as TemporalRevision["kind"], state: row.state == null ? null : parse<T>(row.state), ...(row.entity_version == null ? {} : { entityVersion: Number(row.entity_version) }), ...(row.event_id == null ? {} : { eventId: String(row.event_id) }), ...(row.audit_id == null ? {} : { auditId: String(row.audit_id) }) }) }
/** Production table names; override per deployment through the store options. */
export const MYSQL_TEMPORAL_STORE_TABLES = Object.freeze({ temporalHeads: "temporal_heads", temporalRevisions: "temporal_revisions", temporalSnapshots: "temporal_snapshots" })
export type MySqlTemporalTable = keyof typeof MYSQL_TEMPORAL_STORE_TABLES
export type DrizzleMySqlTemporalHistoryStoreOptions = MySqlTableOptions<MySqlTemporalTable>
export class DrizzleMySqlTemporalHistoryStore<T extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> implements TemporalHistoryStore<T>, TemporalRetentionPort {
  private readonly database: string | undefined
  private readonly t: Readonly<Record<MySqlTemporalTable, string>>
  constructor(private readonly db: MySqlTemporalPool | MySqlTemporalConnection, options: DrizzleMySqlTemporalHistoryStoreOptions = {}) { this.t = resolveMySqlTables(MYSQL_TEMPORAL_STORE_TABLES, options); this.database = options.database }
  private async session<R>(work: (connection: MySqlTemporalConnection) => Promise<R>): Promise<R> { if ("getConnection" in this.db) { const connection = await this.db.getConnection(); try { await connection.beginTransaction!(); const result = await work(connection); await connection.commit!(); return result } catch (error) { await connection.rollback!(); throw error } finally { connection.release?.() } } return work(this.db) }
  /** The rows a prune selects (`?` window, `?` bound): per resource, revisions up to and snapshots below the newest snapshot older than the window. Shared with the dry-run count. */
  private pruneSelection() {
    const floors = `SELECT scope_hash, entity_type, entity_id, MAX(revision) AS revision FROM ${this.t.temporalSnapshots} WHERE occurred_at < TIMESTAMPADD(MICROSECOND, -? * 1000, UTC_TIMESTAMP(3)) GROUP BY scope_hash, entity_type, entity_id`
    const doomed = (table: string, comparison: "<=" | "<", lock = false) => `SELECT x.scope_hash, x.entity_type, x.entity_id, x.revision FROM (${floors}) f JOIN ${table} x ON x.scope_hash = f.scope_hash AND x.entity_type = f.entity_type AND x.entity_id = f.entity_id AND x.revision ${comparison} f.revision WHERE ${notHeld(mysqlHoldTables(this.database), { scope: "x.scope_id" }, lock)} LIMIT ?`
    const statement = (table: string, comparison: "<=" | "<") => `DELETE t FROM ${table} t JOIN (SELECT scope_hash, entity_type, entity_id, revision FROM (${doomed(table, comparison, true)}) picked) d ON t.scope_hash = d.scope_hash AND t.entity_type = d.entity_type AND t.entity_id = d.entity_id AND t.revision = d.revision`
    return { statement, doomed }
  }
  /** Dry run: how many history rows (revisions, then older snapshots) `prune` would select now, at most `cap`; reads only. */
  async countPrunable(request: TemporalPruneRequest & PruneCountRequest): Promise<PruneCount> {
    const { olderThanMs } = validateTemporalPrune(request)
    const { doomed } = this.pruneSelection()
    const [result] = await this.db.query(`SELECT (SELECT COUNT(*) FROM (${doomed(this.t.temporalRevisions, "<=")}) a) + (SELECT COUNT(*) FROM (${doomed(this.t.temporalSnapshots, "<")}) b) n`, [olderThanMs, request.cap, olderThanMs, request.cap])
    return pruneCountOf(Number(rows(result)[0]?.n), request.cap)
  }
  /**
   * Deletes history a snapshot makes unreachable (see `TemporalPruneRequest`): per resource, the newest snapshot older than `olderThanMs` by the database clock is the
   * floor; revisions up to it, then older snapshots, go, at most `limit` rows in all. The floor snapshot itself is never deleted, and a resource without one is untouched.
   * MySQL cannot LIMIT a multi-table DELETE, so the doomed keys come from a derived table; each statement is idempotent, and overlapping prunes can deadlock, so it is repeated.
   */
  async prune(request: TemporalPruneRequest): Promise<TemporalPruneResult> {
    const { olderThanMs, limit } = validateTemporalPrune(request)
    const { statement } = this.pruneSelection()
    const run = async (sql: string, batch: number): Promise<number> => {
      for (let attempt = 0; ; attempt++) {
        try { const [result] = await this.db.query(sql, [olderThanMs, batch]); return Number((result as { affectedRows?: number }).affectedRows ?? 0) } catch (error) { if (!isMySqlDeadlock(error) || attempt >= 5) throw error }
      }
    }
    const revisionRows = await run(statement(this.t.temporalRevisions, "<="), limit)
    if (revisionRows >= limit) return { deleted: revisionRows }
    return { deleted: revisionRows + await run(statement(this.t.temporalSnapshots, "<"), limit - revisionRows) }
  }
  async append(value: NewTemporalRevision<T>): Promise<TemporalRevision<T>> {
    const input = validateTemporalRevision({ ...value, revision: 1 })
    return this.session(async connection => {
      // MySQL evaluates CHECK constraints on the proposed row before ON DUPLICATE
      // KEY UPDATE, so a single upsert cannot advance a head. Advance an existing
      // head with a guarded UPDATE, and insert a head only for "created".
      const [advanced] = await connection.query(`UPDATE ${this.t.temporalHeads} SET revision=LAST_INSERT_ID(revision+1),occurred_at=?,kind=? WHERE scope_hash=UNHEX(SHA2(?,256)) AND entity_type=? AND entity_id=? AND occurred_at<=? AND ((kind='deleted' AND ?='restored') OR (kind<>'deleted' AND ? IN ('updated','deleted')))`, [input.occurredAt, input.kind, input.scopeId, input.entityType, input.entityId, input.occurredAt, input.kind, input.kind])
      let assigned = 0
      if (Number((advanced as { affectedRows?: number }).affectedRows) === 1) {
        const [selected] = await connection.query("SELECT LAST_INSERT_ID() AS revision")
        assigned = Number(rows(selected)[0]?.revision)
      } else if (input.kind === "created") {
        const [created] = await connection.query(`INSERT IGNORE INTO ${this.t.temporalHeads}(scope_id,entity_type,entity_id,revision,occurred_at,kind) VALUES(?,?,?,1,?,'created')`, [input.scopeId, input.entityType, input.entityId, input.occurredAt])
        if (Number((created as { affectedRows?: number }).affectedRows) === 1) assigned = 1
      }
      if (!Number.isSafeInteger(assigned) || assigned < 1) throw new ConflictError("Temporal revision rejected: not chronological, not a valid lifecycle transition, or the entity already exists")
      await connection.query(`INSERT INTO ${this.t.temporalRevisions}(scope_id,entity_type,entity_id,revision,occurred_at,kind,state,entity_version,event_id,audit_id) VALUES(?,?,?,?,?,?,?,?,?,?)`, [input.scopeId, input.entityType, input.entityId, assigned, input.occurredAt, input.kind, input.state === null ? null : JSON.stringify(input.state), input.entityVersion ?? null, input.eventId ?? null, input.auditId ?? null])
      return validateTemporalRevision({ ...input, revision: assigned })
    })
  }
  async saveSnapshot(value: TemporalSnapshot<T>): Promise<void> { const snapshot = validateTemporalSnapshot(value); await this.db.query(`INSERT IGNORE INTO ${this.t.temporalSnapshots}(scope_id,entity_type,entity_id,revision,occurred_at,state) VALUES(?,?,?,?,?,?)`, [snapshot.scopeId, snapshot.entityType, snapshot.entityId, snapshot.revision, snapshot.occurredAt, snapshot.state === null ? null : JSON.stringify(snapshot.state)]) }
  async latestSnapshot(resource: TemporalResource, asOf: Date): Promise<TemporalSnapshot<T> | null> { const [result] = await this.db.query(`SELECT * FROM ${this.t.temporalSnapshots} WHERE scope_hash=UNHEX(SHA2(?,256)) AND entity_type=? AND entity_id=? AND occurred_at<=? ORDER BY revision DESC LIMIT 1`, [resource.scopeId, resource.entityType, resource.entityId, asOf]); const row = rows(result)[0]; return row ? validateTemporalSnapshot({ ...resource, revision: Number(row.revision), occurredAt: new Date(row.occurred_at as string | Date), state: row.state == null ? null : parse<T>(row.state) }) : null }
  async revisions(resource: TemporalResource, options: { afterRevision: number; asOf: Date; limit: number }): Promise<TemporalRevisionPage<T>> { const [result] = await this.db.query(`SELECT * FROM ${this.t.temporalRevisions} WHERE scope_hash=UNHEX(SHA2(?,256)) AND entity_type=? AND entity_id=? AND revision>? AND occurred_at<=? ORDER BY revision LIMIT ?`, [resource.scopeId, resource.entityType, resource.entityId, options.afterRevision, options.asOf, options.limit + 1]); const found = rows(result); return { items: found.slice(0, options.limit).map(decode<T>), hasMore: found.length > options.limit } }

  static { explainMissingDomain(this.prototype, "mysql") }
}
/** DDL for this store, honouring the same database/table options as the store. */
export function mysqlTemporalSchemaSql(options: DrizzleMySqlTemporalHistoryStoreOptions = {}): string { const t = resolveMySqlTables(MYSQL_TEMPORAL_STORE_TABLES, options); return MYSQL_TEMPORAL_SCHEMA_SQL.replace("EXISTS temporal_heads(", `EXISTS ${t.temporalHeads}(`).replace("EXISTS temporal_revisions(", `EXISTS ${t.temporalRevisions}(`).replace("EXISTS temporal_snapshots(", `EXISTS ${t.temporalSnapshots}(`) }
export const MYSQL_TEMPORAL_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS temporal_heads(scope_id VARCHAR(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,scope_hash BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(scope_id,256))) STORED NOT NULL,entity_type VARCHAR(256) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,entity_id VARCHAR(256) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,revision BIGINT UNSIGNED NOT NULL,occurred_at DATETIME(3) NOT NULL,kind VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,PRIMARY KEY(scope_hash,entity_type,entity_id),CHECK(revision>0),CHECK(kind IN ('created','updated','deleted','restored')),CHECK(revision>1 OR kind='created'));CREATE TABLE IF NOT EXISTS temporal_revisions(scope_id VARCHAR(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,scope_hash BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(scope_id,256))) STORED NOT NULL,entity_type VARCHAR(256) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,entity_id VARCHAR(256) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,revision BIGINT UNSIGNED NOT NULL,occurred_at DATETIME(3) NOT NULL,kind VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,state JSON,entity_version BIGINT UNSIGNED,event_id VARCHAR(256),audit_id VARCHAR(256),PRIMARY KEY(scope_hash,entity_type,entity_id,revision),INDEX temporal_revisions_time_idx(scope_hash,entity_type,entity_id,occurred_at,revision),CHECK(kind IN ('created','updated','deleted','restored')),CHECK((kind='deleted' AND state IS NULL) OR (kind<>'deleted' AND state IS NOT NULL)));CREATE TABLE IF NOT EXISTS temporal_snapshots(scope_id VARCHAR(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,scope_hash BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(scope_id,256))) STORED NOT NULL,entity_type VARCHAR(256) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,entity_id VARCHAR(256) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,revision BIGINT UNSIGNED NOT NULL,occurred_at DATETIME(3) NOT NULL,state JSON,PRIMARY KEY(scope_hash,entity_type,entity_id,revision));`
