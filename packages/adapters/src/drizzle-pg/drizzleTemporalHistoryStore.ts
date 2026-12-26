import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { notHeld, pgHoldTables } from "../drizzle-shared/holdGuard"
import { pruneCountOf, type PruneCount, type PruneCountRequest } from "@xonava/core/operation"
import { pgSchemaName } from "./pgSchemaName"
import { pgDate } from "./pgUtils"
import type { NewTemporalRevision, TemporalHistoryStore, TemporalResource, TemporalRevision, TemporalRevisionPage, TemporalSnapshot } from "@xonava/core/temporal"
import { validateTemporalPrune, validateTemporalRevision, validateTemporalSnapshot } from "@xonava/core/temporal"
import type { TemporalPruneRequest, TemporalPruneResult, TemporalRetentionPort } from "@xonava/core/temporal"
import { ConflictError } from "@xonava/core/domain"

interface PgResult { rows: Record<string, unknown>[] }
export interface PgTemporalClient { query(text: string, values?: unknown[]): Promise<PgResult> }
const json = <T>(value: unknown): T => (typeof value === "string" ? JSON.parse(value) : value) as T
function decode<T extends Readonly<Record<string, unknown>>>(row: Record<string, unknown>): TemporalRevision<T> {
  return validateTemporalRevision({ scopeId: String(row.scope_id) as TemporalResource["scopeId"], entityType: String(row.entity_type), entityId: String(row.entity_id), revision: Number(row.revision), occurredAt: pgDate(row.occurred_at), kind: row.kind as TemporalRevision["kind"], state: row.state == null ? null : json<T>(row.state), ...(row.entity_version == null ? {} : { entityVersion: Number(row.entity_version) }), ...(row.event_id == null ? {} : { eventId: String(row.event_id) }), ...(row.audit_id == null ? {} : { auditId: String(row.audit_id) }) })
}

export class DrizzlePgTemporalHistoryStore<T extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> implements TemporalHistoryStore<T>, TemporalRetentionPort {
  constructor(private readonly db: PgTemporalClient, private readonly schema = "public") { pgSchemaName(schema) }
  async append(value: NewTemporalRevision<T>): Promise<TemporalRevision<T>> {
    const input = validateTemporalRevision({ ...value, revision: 1 })
    // PostgreSQL evaluates CHECK constraints on the proposed row before it
    // resolves ON CONFLICT, so an upsert that proposes revision 1 with a
    // non-"created" kind always fails. Advance an existing head with a guarded
    // UPDATE (row-locked, re-checked after the lock) and insert a new head only
    // for "created". Anything else returns no row and is rejected below.
    const h = `${this.schema}.temporal_heads`
    const result = await this.db.query(`WITH advanced AS (UPDATE ${h} SET revision=revision+1,occurred_at=$4,kind=$5::text WHERE scope_id=$1 AND entity_type=$2 AND entity_id=$3 AND occurred_at<=$4 AND ((kind='deleted' AND $5::text='restored') OR (kind<>'deleted' AND $5::text IN ('updated','deleted'))) RETURNING revision), created AS (INSERT INTO ${h}(scope_id,entity_type,entity_id,revision,occurred_at,kind) SELECT $1,$2,$3,1,$4,$5::text WHERE $5::text='created' AND NOT EXISTS (SELECT 1 FROM advanced) ON CONFLICT(scope_id,entity_type,entity_id) DO NOTHING RETURNING revision), next AS (SELECT revision FROM advanced UNION ALL SELECT revision FROM created) INSERT INTO ${this.schema}.temporal_revisions(scope_id,entity_type,entity_id,revision,occurred_at,kind,state,entity_version,event_id,audit_id) SELECT $1,$2,$3,next.revision,$4,$5::text,$6::jsonb,$7,$8,$9 FROM next RETURNING *`, [input.scopeId, input.entityType, input.entityId, input.occurredAt, input.kind, input.state === null ? null : JSON.stringify(input.state), input.entityVersion ?? null, input.eventId ?? null, input.auditId ?? null])
    if (!result.rows[0]) throw new ConflictError("Temporal revision rejected: not chronological, not a valid lifecycle transition, or the entity already exists")
    return decode<T>(result.rows[0])
  }
  /** The rows a prune selects ($1 is the window, $2 the bound): per resource, revisions up to and snapshots below the newest snapshot older than the window. Shared with the dry-run count. */
  private pruneSelection() {
    const snapshots = `${this.schema}.temporal_snapshots`, revisions = `${this.schema}.temporal_revisions`
    const floors = `SELECT scope_id, entity_type, entity_id, MAX(revision) AS revision FROM ${snapshots} WHERE occurred_at < clock_timestamp() - ($1 * interval '1 millisecond') GROUP BY scope_id, entity_type, entity_id`
    const doomed = (table: string, comparison: "<=" | "<") => `SELECT t.scope_id, t.entity_type, t.entity_id, t.revision FROM (${floors}) f JOIN ${table} t ON t.scope_id = f.scope_id AND t.entity_type = f.entity_type AND t.entity_id = f.entity_id AND t.revision ${comparison} f.revision WHERE ${notHeld(pgHoldTables(this.schema), { scope: "t.scope_id" })} LIMIT $2`
    return { snapshots, revisions, doomed }
  }
  /** Dry run: how many history rows (revisions, then older snapshots) `prune` would select now, at most `cap`; reads only. */
  async countPrunable(request: TemporalPruneRequest & PruneCountRequest): Promise<PruneCount> {
    const { olderThanMs } = validateTemporalPrune(request)
    const { snapshots, revisions, doomed } = this.pruneSelection()
    const result = await this.db.query(`SELECT (SELECT count(*) FROM (${doomed(revisions, "<=")}) AS a)::int + (SELECT count(*) FROM (${doomed(snapshots, "<")}) AS b)::int AS n`, [olderThanMs, request.cap])
    return pruneCountOf(Number(result.rows[0]?.n), request.cap)
  }
  /**
   * Deletes history a snapshot makes unreachable (see `TemporalPruneRequest`): per resource, the newest snapshot older than `olderThanMs` by the database clock is the
   * floor; revisions up to it, then older snapshots, go, at most `limit` rows in all. The floor snapshot itself is never deleted, and a resource without one is untouched.
   */
  async prune(request: TemporalPruneRequest): Promise<TemporalPruneResult> {
    const { olderThanMs, limit } = validateTemporalPrune(request)
    const { snapshots, revisions, doomed } = this.pruneSelection()
    const removed = (await this.db.query(`WITH gone AS (DELETE FROM ${revisions} WHERE (scope_id, entity_type, entity_id, revision) IN (${doomed(revisions, "<=")}) RETURNING 1) SELECT count(*)::int AS deleted FROM gone`, [olderThanMs, limit])).rows[0]?.deleted
    const revisionRows = Number(removed ?? 0)
    if (revisionRows >= limit) return { deleted: revisionRows }
    const older = (await this.db.query(`WITH gone AS (DELETE FROM ${snapshots} WHERE (scope_id, entity_type, entity_id, revision) IN (${doomed(snapshots, "<")}) RETURNING 1) SELECT count(*)::int AS deleted FROM gone`, [olderThanMs, limit - revisionRows])).rows[0]?.deleted
    return { deleted: revisionRows + Number(older ?? 0) }
  }
  async saveSnapshot(value: TemporalSnapshot<T>): Promise<void> { const s = validateTemporalSnapshot(value); await this.db.query(`INSERT INTO ${this.schema}.temporal_snapshots(scope_id,entity_type,entity_id,revision,occurred_at,state) VALUES($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT DO NOTHING`, [s.scopeId, s.entityType, s.entityId, s.revision, s.occurredAt, s.state === null ? null : JSON.stringify(s.state)]) }
  async latestSnapshot(resource: TemporalResource, asOf: Date): Promise<TemporalSnapshot<T> | null> { const result = await this.db.query(`SELECT * FROM ${this.schema}.temporal_snapshots WHERE scope_id=$1 AND entity_type=$2 AND entity_id=$3 AND occurred_at<=$4 ORDER BY revision DESC LIMIT 1`, [resource.scopeId, resource.entityType, resource.entityId, asOf]); const row = result.rows[0]; return row ? validateTemporalSnapshot({ ...resource, revision: Number(row.revision), occurredAt: pgDate(row.occurred_at), state: row.state == null ? null : json<T>(row.state) }) : null }
  async revisions(resource: TemporalResource, options: { afterRevision: number; asOf: Date; limit: number }): Promise<TemporalRevisionPage<T>> { const result = await this.db.query(`SELECT * FROM ${this.schema}.temporal_revisions WHERE scope_id=$1 AND entity_type=$2 AND entity_id=$3 AND revision>$4 AND occurred_at<=$5 ORDER BY revision LIMIT $6`, [resource.scopeId, resource.entityType, resource.entityId, options.afterRevision, options.asOf, options.limit + 1]); return { items: result.rows.slice(0, options.limit).map(decode<T>), hasMore: result.rows.length > options.limit } }

  static { explainMissingDomain(this.prototype, "postgres") }
}

/** DDL for this store in the given schema. */
export function postgresTemporalSchemaSql(schema = "public"): string {
  pgSchemaName(schema)
  return `CREATE TABLE IF NOT EXISTS ${schema}.temporal_heads(scope_id text NOT NULL,entity_type text NOT NULL,entity_id text NOT NULL,revision bigint NOT NULL CHECK(revision>0),occurred_at timestamptz NOT NULL,kind text NOT NULL CHECK(kind IN ('created','updated','deleted','restored')),CHECK(revision>1 OR kind='created'),PRIMARY KEY(scope_id,entity_type,entity_id));CREATE TABLE IF NOT EXISTS ${schema}.temporal_revisions(scope_id text NOT NULL,entity_type text NOT NULL,entity_id text NOT NULL,revision bigint NOT NULL CHECK(revision>0),occurred_at timestamptz NOT NULL,kind text NOT NULL CHECK(kind IN ('created','updated','deleted','restored')),state jsonb,entity_version bigint,event_id text,audit_id text,CHECK((kind='deleted' AND state IS NULL) OR (kind<>'deleted' AND state IS NOT NULL)),PRIMARY KEY(scope_id,entity_type,entity_id,revision));CREATE INDEX IF NOT EXISTS temporal_revisions_time_idx ON ${schema}.temporal_revisions(scope_id,entity_type,entity_id,occurred_at,revision);CREATE TABLE IF NOT EXISTS ${schema}.temporal_snapshots(scope_id text NOT NULL,entity_type text NOT NULL,entity_id text NOT NULL,revision bigint NOT NULL CHECK(revision>=0),occurred_at timestamptz NOT NULL,state jsonb,PRIMARY KEY(scope_id,entity_type,entity_id,revision));`
}
/** @deprecated use postgresTemporalSchemaSql(schema); kept for the test fixture schema. */
export const POSTGRES_TEMPORAL_SCHEMA_SQL = postgresTemporalSchemaSql("framework_test")
