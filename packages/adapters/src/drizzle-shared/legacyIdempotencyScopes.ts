import { ConfigurationError, encodeExecutionScopeId } from "@xonava/core/domain"
import { FRAMEWORK_IDEMPOTENCY_SCOPES_CHECK_KEY, frameworkIdempotencyScopesCheckKey } from "@xonava/core/bootstrap"
import { decodePersistedJobScope, jobIdempotencyScope, readPersistedScopeKey } from "./jobScope"

/**
 * One-time migration of the idempotency scope encoding of releases before 0.5.0.
 *
 * Before 0.5.0 a tenant's idempotency scope was `tenant:<len>:<tenantId>[:rest]` (idempotency records) or `tenant:<tenantId>` (jobs,
 * whose non-tenant scopes were the bare words `platform` and `system`). From 0.5.0 every idempotency scope starts with the
 * execution scope id (`fscope:v1:<base64url canonical JSON>`) and the runtime understands nothing else. Stored keys cannot be
 * re-encoded in SQL (base64url of canonical JSON; D1 has no base64), so this module rewrites them from application code, in bounded
 * batches, and a startup check refuses readiness until none is left.
 */

/** Prefix of every legacy tenant idempotency scope; no scope written by 0.5.0 starts with it. */
export const LEGACY_TENANT_SCOPE_PREFIX = "tenant:"

/** Default and largest number of rows read (and then rewritten one by one) per batch. */
export const DEFAULT_LEGACY_SCOPE_BATCH_SIZE = 500
export const MAX_LEGACY_SCOPE_BATCH_SIZE = 5000

/** The default physical table names of a dialect: its framework schema's idempotency table and jobs table. */
export interface LegacyScopeDefaultTables { readonly idempotency: string; readonly jobs: string }

/** Options shared by `migrateLegacyIdempotencyScopes` and the startup check of every dialect. */
export interface LegacyIdempotencyScopeOptions {
  /**
   * Physical table names of the framework idempotency table (`idempotency_receipts`; `idempotency` on MySQL) and the jobs table,
   * as given to `createXFrameworkSchema({ tables })`. `null` skips a table (a deployment without jobs, or whose idempotency
   * records live only in tables named in `additionalIdempotencyTables`).
   */
  readonly tables?: {
    readonly idempotency?: string | null
    readonly jobs?: string | null
  }
  /** Further idempotency tables with `scope` and `key` columns, such as a custom table passed to the idempotency store. */
  readonly additionalIdempotencyTables?: readonly string[]
  /** Rows read per batch (default 500, at most 5000). */
  readonly batchSize?: number
  /**
   * The datasource the startup check covers. The check then satisfies `framework-idempotency-scopes:<datasourceKey>` in readiness
   * and no other datasource. Without it the check carries the bare `framework-idempotency-scopes` key, which satisfies nothing.
   */
  readonly datasourceKey?: string
}

/** Why a legacy row was left in place. */
export type LegacyScopeConflictReason =
  /** The rewritten (scope, key) already exists in the table: the new row wins, the legacy row stays for you to resolve. */
  | "collision"
  /** The legacy scope is not in a format 0.4.x wrote, so the tenant cannot be derived. */
  | "unparseable"
  /** The rewritten scope does not fit the scope column. */
  | "too-long"

export interface LegacyScopeConflict {
  readonly table: string
  readonly scope: string
  /** The idempotency key, or the job id for the jobs table. */
  readonly key: string
  readonly reason: LegacyScopeConflictReason
}

export interface LegacyIdempotencyScopeMigrationResult {
  /** Rows rewritten to the `fscope:v1:` form by this run. */
  readonly rewritten: number
  /** Legacy rows left in place because the rewrite was not possible; never deleted. Resolve them, then run again. */
  readonly conflicts: number
  /** The first conflicts, for diagnosis (at most {@link MAX_REPORTED_CONFLICTS}). */
  readonly conflictSamples: readonly LegacyScopeConflict[]
}

export const MAX_REPORTED_CONFLICTS = 20

/** What a dialect must provide: identifier rendering, a read, a write and the classification of write failures. */
export interface LegacyScopeDialect {
  /** `PostgreSQL`, `MySQL` or `D1`, for messages. */
  readonly label: string
  /** The 1-based parameter placeholder: `$1` or `?`. */
  placeholder(index: number): string
  /** A validated and quoted column name. */
  column(name: string): string
  select(sql: string, params: readonly unknown[]): Promise<Record<string, unknown>[]>
  /** Runs a write and returns the number of affected rows. */
  execute(sql: string, params: readonly unknown[]): Promise<number>
  /** Classifies a failed write: a unique violation or an over-long value is a conflict, anything else is rethrown. */
  classifyWriteError(error: unknown): "collision" | "too-long" | null
}

/** A table the engine reads, already validated and rendered by the dialect. */
export interface LegacyScopeTable {
  /** The validated physical name, for messages. */
  readonly name: string
  /** The rendered (quoted, optionally qualified) reference used in SQL. */
  readonly sql: string
}

export interface LegacyScopePlan {
  readonly idempotencyTables: readonly LegacyScopeTable[]
  readonly jobs: LegacyScopeTable | undefined
  readonly batchSize: number
}

export function legacyScopeBatchSize(value: unknown): number {
  if (value === undefined) return DEFAULT_LEGACY_SCOPE_BATCH_SIZE
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_LEGACY_SCOPE_BATCH_SIZE) {
    throw new ConfigurationError(`legacy idempotency scope batchSize must be an integer from 1 to ${MAX_LEGACY_SCOPE_BATCH_SIZE}`)
  }
  return value
}

/** The readiness key of the check: per datasource when named, otherwise the bare prefix (which satisfies nothing). */
export function legacyScopesCheckKey(datasourceKey: string | undefined): string {
  return datasourceKey === undefined ? FRAMEWORK_IDEMPOTENCY_SCOPES_CHECK_KEY : frameworkIdempotencyScopesCheckKey(datasourceKey)
}

/** Resolves the tables to cover from the options: the framework defaults, overrides, nulls and extra idempotency tables. */
export function legacyScopeTableNames(options: LegacyIdempotencyScopeOptions, defaults: LegacyScopeDefaultTables): { readonly idempotency: readonly string[]; readonly jobs: string | undefined } {
  if (options === null || typeof options !== "object") throw new ConfigurationError("legacy idempotency scope options must be an object")
  const configured = options.tables === undefined ? {} : options.tables
  if (configured === null || typeof configured !== "object") throw new ConfigurationError("legacy idempotency scope tables must be an object")
  for (const key of Object.keys(configured)) {
    if (!Object.hasOwn(defaults, key)) throw new ConfigurationError(`Unknown legacy idempotency scope table "${key.replace(/[^A-Za-z0-9_]/g, "").slice(0, 64)}" names no table this migration covers. Fix: configure only the table keys the migration defines, or remove the entry.`)
  }
  const pick = (key: keyof LegacyScopeDefaultTables): string | undefined => {
    const value = configured[key]
    return value === null ? undefined : value ?? defaults[key]
  }
  const extra = options.additionalIdempotencyTables ?? []
  if (!Array.isArray(extra)) throw new ConfigurationError("additionalIdempotencyTables must be an array of table names")
  const idempotency = [pick("idempotency"), ...extra].filter((name): name is string => name !== undefined)
  if (new Set(idempotency).size !== idempotency.length) throw new ConfigurationError("legacy idempotency scope tables must be distinct")
  return { idempotency, jobs: pick("jobs") }
}

/**
 * Parses `tenant:<len>:<tenantId>[:rest]`, the 0.4.x idempotency record scope. The length must be canonical decimal (`tenant:01:x` is
 * not a second spelling of `tenant:1:x`), the tenant id must be followed by `:` or the end, and a blank or empty id is not a tenant.
 * `rest` keeps its leading `:`. Returns `null` for anything else.
 */
export function parseLegacyIdempotencyScope(scope: string): { readonly tenantId: string; readonly rest: string } | null {
  const match = /^tenant:(0|[1-9]\d*):/.exec(scope)
  if (!match) return null
  const length = Number(match[1])
  if (!Number.isSafeInteger(length)) return null
  const start = match[0].length
  const end = start + length
  if (end > scope.length) return null
  if (end !== scope.length && scope[end] !== ":") return null
  const tenantId = scope.slice(start, end)
  if (tenantId.trim() === "") return null
  return { tenantId, rest: scope.slice(end) }
}

/** Re-encodes a legacy idempotency record scope, or `null` when it cannot be parsed or its tenant has no scope id. */
export function rewriteLegacyIdempotencyScope(scope: string): string | null {
  const parsed = parseLegacyIdempotencyScope(scope)
  if (parsed === null) return null
  try {
    return `${encodeExecutionScopeId({ kind: "tenant", tenantId: parsed.tenantId })}${parsed.rest}`
  } catch {
    return null
  }
}

/**
 * The new idempotency scope of a legacy job row. The row's own columns are the source of truth and must agree with the legacy value:
 * `tenant:<tenant_id>` for a tenant job, or the bare `platform` / `system` of its `scope` column. A row whose columns disagree is
 * refused with a ConfigurationError (naming the job id only), never rewritten.
 */
export function rewriteLegacyJobScope(row: Record<string, unknown>): string {
  const id = String(row.id)
  const legacy = String(row.idempotency_scope)
  const scope = row.scope
  const tenantId = row.tenant_id === null || row.tenant_id === undefined ? null : String(row.tenant_id)
  const refuse = (): never => { throw new ConfigurationError(`Job ${id} has an idempotency scope that disagrees with its tenant_id and scope columns, so it cannot be migrated. Fix: repair or remove the row, then run migrateLegacyIdempotencyScopes again`) }
  if (legacy.startsWith(LEGACY_TENANT_SCOPE_PREFIX)) {
    if (scope !== "tenant" || tenantId === null || legacy !== `${LEGACY_TENANT_SCOPE_PREFIX}${tenantId}`) return refuse()
    try { return jobIdempotencyScope({ kind: "tenant", tenantId }) } catch { return refuse() }
  }
  if (legacy !== scope || (scope !== "platform" && scope !== "system") || tenantId !== null) return refuse()
  try { return jobIdempotencyScope(decodePersistedJobScope(scope, null, readPersistedScopeKey(row.scope_key))) } catch { return refuse() }
}

const text = (value: unknown): string => String(value)

/** Rewrites every legacy row of the plan's tables, batch by batch. Idempotent; never deletes. */
export async function migrateLegacyScopes(dialect: LegacyScopeDialect, plan: LegacyScopePlan): Promise<LegacyIdempotencyScopeMigrationResult> {
  let rewritten = 0
  let conflicts = 0
  const samples: LegacyScopeConflict[] = []
  const conflict = (entry: LegacyScopeConflict): void => {
    conflicts += 1
    if (samples.length < MAX_REPORTED_CONFLICTS) samples.push(entry)
  }
  const p = (index: number): string => dialect.placeholder(index)
  const scope = dialect.column("scope")
  const key = dialect.column("key")

  /** One rewrite: `true` when a row changed, `false` when it vanished meanwhile, a reason when it cannot be rewritten. */
  const rewrite = async (sql: string, params: readonly unknown[]): Promise<boolean | LegacyScopeConflictReason> => {
    try { return (await dialect.execute(sql, params)) > 0 } catch (error) {
      const reason = dialect.classifyWriteError(error)
      if (reason === null) throw error
      return reason
    }
  }

  for (const table of plan.idempotencyTables) {
    let cursor: { readonly scope: string; readonly key: string } | undefined
    for (;;) {
      const rows = await dialect.select(
        `SELECT ${scope}, ${key} FROM ${table.sql} WHERE ${scope} LIKE '${LEGACY_TENANT_SCOPE_PREFIX}%'${cursor === undefined ? "" : ` AND (${scope}, ${key}) > (${p(1)}, ${p(2)})`} ORDER BY ${scope}, ${key} LIMIT ${plan.batchSize}`,
        cursor === undefined ? [] : [cursor.scope, cursor.key],
      )
      for (const row of rows) {
        const old = text(row.scope)
        const rowKey = text(row.key)
        const next = rewriteLegacyIdempotencyScope(old)
        if (next === null) { conflict({ table: table.name, scope: old, key: rowKey, reason: "unparseable" }); continue }
        const outcome = await rewrite(`UPDATE ${table.sql} SET ${scope} = ${p(1)} WHERE ${scope} = ${p(2)} AND ${key} = ${p(3)}`, [next, old, rowKey])
        if (outcome === true) rewritten += 1
        else if (outcome !== false) conflict({ table: table.name, scope: old, key: rowKey, reason: outcome })
      }
      if (rows.length < plan.batchSize) break
      const last = rows[rows.length - 1]!
      cursor = { scope: text(last.scope), key: text(last.key) }
    }
  }

  if (plan.jobs !== undefined) {
    const jobs = plan.jobs
    const idempotencyScope = dialect.column("idempotency_scope")
    const id = dialect.column("id")
    let after: string | undefined
    for (;;) {
      const rows = await dialect.select(
        `SELECT ${id}, ${dialect.column("tenant_id")}, ${scope}, ${dialect.column("scope_key")}, ${idempotencyScope} FROM ${jobs.sql} WHERE (${idempotencyScope} LIKE '${LEGACY_TENANT_SCOPE_PREFIX}%' OR ${idempotencyScope} IN ('platform', 'system'))${after === undefined ? "" : ` AND ${id} > ${p(1)}`} ORDER BY ${id} LIMIT ${plan.batchSize}`,
        after === undefined ? [] : [after],
      )
      for (const row of rows) {
        const next = rewriteLegacyJobScope(row)
        const old = text(row.idempotency_scope)
        const outcome = await rewrite(`UPDATE ${jobs.sql} SET ${idempotencyScope} = ${p(1)} WHERE ${id} = ${p(2)} AND ${idempotencyScope} = ${p(3)}`, [next, text(row.id), old])
        if (outcome === true) rewritten += 1
        else if (outcome !== false) conflict({ table: jobs.name, scope: old, key: text(row.id), reason: outcome })
      }
      if (rows.length < plan.batchSize) break
      after = text(rows[rows.length - 1]!.id)
    }
  }
  return { rewritten, conflicts, conflictSamples: samples }
}

/**
 * The tables that still hold a legacy scope row (names only), found with one `LIMIT 1` probe per table: `scope LIKE 'tenant:%'` for
 * idempotency tables, and the legacy `tenant:%` and bare `platform` / `system` values for jobs.
 */
export async function findLegacyScopeTables(dialect: LegacyScopeDialect, plan: LegacyScopePlan): Promise<string[]> {
  const found: string[] = []
  const scope = dialect.column("scope")
  for (const table of plan.idempotencyTables) {
    if ((await dialect.select(`SELECT 1 AS present FROM ${table.sql} WHERE ${scope} LIKE '${LEGACY_TENANT_SCOPE_PREFIX}%' LIMIT 1`, [])).length > 0) found.push(table.name)
  }
  if (plan.jobs !== undefined) {
    const idempotencyScope = dialect.column("idempotency_scope")
    const legacyJob = (await dialect.select(`SELECT 1 AS present FROM ${plan.jobs.sql} WHERE ${idempotencyScope} LIKE '${LEGACY_TENANT_SCOPE_PREFIX}%' LIMIT 1`, [])).length > 0
      || (await dialect.select(`SELECT 1 AS present FROM ${plan.jobs.sql} WHERE ${idempotencyScope} IN ('platform', 'system') LIMIT 1`, [])).length > 0
    if (legacyJob) found.push(plan.jobs.name)
  }
  return found
}

/** Throws a ConfigurationError naming the tables (never values) when a legacy scope row remains. */
export async function assertNoLegacyScopes(dialect: LegacyScopeDialect, plan: LegacyScopePlan): Promise<void> {
  const found = await findLegacyScopeTables(dialect, plan)
  if (found.length > 0) {
    throw new ConfigurationError(`${dialect.label} tables still hold idempotency scopes in the removed pre-0.5.0 encoding (${found.join(", ")}). Fix: run migrateLegacyIdempotencyScopes once during a maintenance window, resolve the conflicts it reports, then start again`)
  }
}
