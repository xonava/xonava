import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { D1_HOLD_TABLES, notHeld } from "../drizzle-shared/holdGuard"
import type { NewTemporalRevision, TemporalHistoryStore, TemporalResource, TemporalRevision, TemporalRevisionPage, TemporalSnapshot } from "@xonava/core/temporal"
import { validateTemporalPrune, validateTemporalRevision, validateTemporalSnapshot } from "@xonava/core/temporal"
import type { TemporalPruneRequest, TemporalPruneResult, TemporalRetentionPort } from "@xonava/core/temporal"
export interface D1TemporalStatement { bind(...values: unknown[]): D1TemporalStatement; run(): Promise<{ meta?: { changes?: number } }>; all(): Promise<{ results?: Record<string, unknown>[] }>; first(): Promise<Record<string, unknown> | null> }
interface D1Like { prepare(sql: string): D1TemporalStatement; batch(statements: D1TemporalStatement[]): Promise<unknown[]> }
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T
function decode<T extends Readonly<Record<string, unknown>>>(row: Record<string, unknown>): TemporalRevision<T> { return validateTemporalRevision({ scopeId: String(row.scope_id) as TemporalResource["scopeId"], entityType: String(row.entity_type), entityId: String(row.entity_id), revision: Number(row.revision), occurredAt: new Date(Number(row.occurred_at_ms)), kind: row.kind as TemporalRevision["kind"], state: row.state == null ? null : parse<T>(row.state), ...(row.entity_version == null ? {} : { entityVersion: Number(row.entity_version) }), ...(row.event_id == null ? {} : { eventId: String(row.event_id) }), ...(row.audit_id == null ? {} : { auditId: String(row.audit_id) }) }) }
export class DrizzleD1TemporalHistoryStore<T extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> implements TemporalHistoryStore<T>, TemporalRetentionPort {
  constructor(private readonly db: D1Like) {}
  async append(value: NewTemporalRevision<T>): Promise<TemporalRevision<T>> { return this.appendWithStatements(value, []) }
  /**
   * Deletes history a snapshot makes unreachable (see `TemporalPruneRequest`): per resource, the newest snapshot older than `olderThanMs` by the database clock is the
   * floor; revisions up to it, then older snapshots, go, at most `limit` rows in all. The floor snapshot itself is never deleted, and a resource without one is untouched.
   */
  async prune(request: TemporalPruneRequest): Promise<TemporalPruneResult> {
    const { olderThanMs, limit } = validateTemporalPrune(request)
    // The newest snapshot older than the cutoff per resource, written without GROUP BY: SQLite would otherwise scan the primary key to avoid a sort, instead of reading the (small) set the time index selects.
    const cutoff = "CAST(unixepoch('subsec')*1000 AS INTEGER) - ?"
    const floors = `SELECT s.scope_id, s.entity_type, s.entity_id, s.revision FROM framework_temporal_snapshots s WHERE s.occurred_at_ms < ${cutoff} AND NOT EXISTS (SELECT 1 FROM framework_temporal_snapshots n WHERE n.scope_id = s.scope_id AND n.entity_type = s.entity_type AND n.entity_id = s.entity_id AND n.revision > s.revision AND n.occurred_at_ms < ${cutoff})`
    const statement = (table: string, comparison: "<=" | "<") => `DELETE FROM ${table} WHERE (scope_id, entity_type, entity_id, revision) IN (SELECT x.scope_id, x.entity_type, x.entity_id, x.revision FROM (${floors}) f JOIN ${table} x ON x.scope_id = f.scope_id AND x.entity_type = f.entity_type AND x.entity_id = f.entity_id AND x.revision ${comparison} f.revision WHERE ${notHeld(D1_HOLD_TABLES, { scope: "x.scope_id" })} LIMIT ?)`
    const run = async (table: string, comparison: "<=" | "<", batch: number): Promise<number> => (await this.db.prepare(statement(table, comparison)).bind(olderThanMs, olderThanMs, batch).run()).meta?.changes ?? 0
    const revisionRows = await run("framework_temporal_revisions", "<=", limit)
    if (revisionRows >= limit) return { deleted: revisionRows }
    return { deleted: revisionRows + await run("framework_temporal_snapshots", "<", limit - revisionRows) }
  }
  /** Commits participant statements and the history append in one D1 batch. */
  async appendWithStatements(value: NewTemporalRevision<T>, participantStatements: readonly D1TemporalStatement[]): Promise<TemporalRevision<T>> {
    const input = validateTemporalRevision({ ...value, revision: 1 })
    const results = await this.db.batch([
      ...participantStatements,
      this.db.prepare("INSERT INTO framework_temporal_heads(scope_id,entity_type,entity_id,revision,occurred_at_ms,kind) VALUES(?,?,?,1,?,?) ON CONFLICT(scope_id,entity_type,entity_id) DO UPDATE SET revision=revision+1,occurred_at_ms=excluded.occurred_at_ms,kind=excluded.kind").bind(input.scopeId, input.entityType, input.entityId, input.occurredAt.getTime(), input.kind),
      this.db.prepare("INSERT INTO framework_temporal_revisions(scope_id,entity_type,entity_id,revision,occurred_at_ms,kind,state,entity_version,event_id,audit_id) SELECT ?,?,?,revision,?,?,?,?,?,? FROM framework_temporal_heads WHERE scope_id=? AND entity_type=? AND entity_id=? RETURNING *").bind(input.scopeId, input.entityType, input.entityId, input.occurredAt.getTime(), input.kind, input.state === null ? null : JSON.stringify(input.state), input.entityVersion ?? null, input.eventId ?? null, input.auditId ?? null, input.scopeId, input.entityType, input.entityId),
    ])
    const returned = results[participantStatements.length + 1] as { results?: Record<string, unknown>[] } | undefined
    const row = returned?.results?.[0]
    if (!row) throw new Error("D1 temporal append returned no revision")
    return decode<T>(row)
  }
  async saveSnapshot(value: TemporalSnapshot<T>): Promise<void> { const snapshot = validateTemporalSnapshot(value); await this.db.prepare("INSERT OR IGNORE INTO framework_temporal_snapshots(scope_id,entity_type,entity_id,revision,occurred_at_ms,state) VALUES(?,?,?,?,?,?)").bind(snapshot.scopeId, snapshot.entityType, snapshot.entityId, snapshot.revision, snapshot.occurredAt.getTime(), snapshot.state === null ? null : JSON.stringify(snapshot.state)).run() }
  async latestSnapshot(resource: TemporalResource, asOf: Date): Promise<TemporalSnapshot<T> | null> { const row = await this.db.prepare("SELECT * FROM framework_temporal_snapshots WHERE scope_id=? AND entity_type=? AND entity_id=? AND occurred_at_ms<=? ORDER BY revision DESC LIMIT 1").bind(resource.scopeId, resource.entityType, resource.entityId, asOf.getTime()).first(); return row ? validateTemporalSnapshot({ ...resource, revision: Number(row.revision), occurredAt: new Date(Number(row.occurred_at_ms)), state: row.state == null ? null : parse<T>(row.state) }) : null }
  async revisions(resource: TemporalResource, options: { afterRevision: number; asOf: Date; limit: number }): Promise<TemporalRevisionPage<T>> { const result = await this.db.prepare("SELECT * FROM framework_temporal_revisions WHERE scope_id=? AND entity_type=? AND entity_id=? AND revision>? AND occurred_at_ms<=? ORDER BY revision LIMIT ?").bind(resource.scopeId, resource.entityType, resource.entityId, options.afterRevision, options.asOf.getTime(), options.limit + 1).all(); const rows = result.results ?? []; return { items: rows.slice(0, options.limit).map(decode<T>), hasMore: rows.length > options.limit } }

  static { explainMissingDomain(this.prototype, "d1") }
}
export const D1_TEMPORAL_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS framework_temporal_heads(scope_id TEXT NOT NULL,entity_type TEXT NOT NULL,entity_id TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),occurred_at_ms INTEGER NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('created','updated','deleted','restored')),PRIMARY KEY(scope_id,entity_type,entity_id));CREATE TRIGGER IF NOT EXISTS framework_temporal_heads_initial BEFORE INSERT ON framework_temporal_heads WHEN NEW.kind<>'created' AND NOT EXISTS(SELECT 1 FROM framework_temporal_heads WHERE scope_id=NEW.scope_id AND entity_type=NEW.entity_type AND entity_id=NEW.entity_id) BEGIN SELECT RAISE(ABORT,'temporal revision stream must begin with creation');END;CREATE TRIGGER IF NOT EXISTS framework_temporal_heads_transition BEFORE UPDATE ON framework_temporal_heads WHEN NEW.occurred_at_ms<OLD.occurred_at_ms OR (OLD.kind='deleted' AND NEW.kind<>'restored') OR (OLD.kind<>'deleted' AND NEW.kind NOT IN ('updated','deleted')) BEGIN SELECT RAISE(ABORT,'invalid temporal revision transition');END;CREATE TABLE IF NOT EXISTS framework_temporal_revisions(scope_id TEXT NOT NULL,entity_type TEXT NOT NULL,entity_id TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),occurred_at_ms INTEGER NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('created','updated','deleted','restored')),state TEXT,entity_version INTEGER,event_id TEXT,audit_id TEXT,CHECK((kind='deleted' AND state IS NULL) OR (kind<>'deleted' AND state IS NOT NULL)),PRIMARY KEY(scope_id,entity_type,entity_id,revision));CREATE INDEX IF NOT EXISTS framework_temporal_revisions_time_idx ON framework_temporal_revisions(scope_id,entity_type,entity_id,occurred_at_ms,revision);CREATE TABLE IF NOT EXISTS framework_temporal_snapshots(scope_id TEXT NOT NULL,entity_type TEXT NOT NULL,entity_id TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>=0),occurred_at_ms INTEGER NOT NULL,state TEXT,PRIMARY KEY(scope_id,entity_type,entity_id,revision));`
