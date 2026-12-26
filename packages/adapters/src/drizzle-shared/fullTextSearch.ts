import { getTableName, sql, type AnyColumn, type SQL, type Table } from "drizzle-orm"
import { ConfigurationError, ValidationError, resolveNumberSetting } from "@xonava/core/domain"
import { validateSearchRequest, type SearchPort, type SearchRequest, type SearchResult } from "@xonava/core/query"

export type FullTextDialect = "postgres" | "mysql" | "sqlite"

/** The table a full-text index covers, as `defineDrizzleEntity` returns it. */
export interface FullTextSearchEntity {
  readonly definition: { readonly name: string }
  readonly table: Table
  readonly columnMap: Readonly<Record<string, AnyColumn>>
}

export interface FullTextIndexOptions {
  /** The fields one index covers, in order. A search must name exactly these fields. */
  readonly fields: readonly string[]
  /** The PostgreSQL schema (or MySQL database) holding the table; defaults to the schema the Drizzle table was declared in, if any. */
  readonly schema?: string
  /** PostgreSQL text search configuration (a `pg_ts_config` name such as `simple` or `english`). Defaults to `simple`. */
  readonly pgConfig?: string
  /** The primary key field the hits carry. Defaults to `id`. */
  readonly idField?: string
}

export interface FullTextPortOptions extends FullTextIndexOptions {
  readonly portKey: string
  /** The field holding the tenant. When set, a search runs only under a tenant scope and matches only that tenant's rows. */
  readonly tenantField?: string
  /** Most hits one search returns. Defaults to 100 (the default `maxInValues` of a list plan). */
  readonly maxResults?: number
  /** The longest search text, in UTF-8 bytes. */
  readonly maxQueryBytes?: number
}

const MAX_IDENTIFIER = 63
const DEFAULT_MAX_RESULTS = 100
const DEFAULT_MAX_QUERY_BYTES = 4096

function assertDialect(dialect: string): void {
  if (dialect !== "postgres" && dialect !== "mysql" && dialect !== "sqlite") throw new ConfigurationError(`Full-text search does not support the "${dialect}" dialect. Fix: use postgres, mysql or sqlite.`)
}

const quoteFor = (dialect: FullTextDialect) => (name: string): string => dialect === "mysql" ? `\`${name.replaceAll("`", "``")}\`` : `"${name.replaceAll("\"", "\"\"")}"`

interface Resolved {
  readonly table: string
  readonly schema: string | undefined
  readonly columns: readonly string[]
  readonly fields: readonly string[]
  readonly idColumn: string
  readonly idField: string
  readonly config: string
}

function resolve(entity: FullTextSearchEntity, options: FullTextIndexOptions): Resolved {
  const name = entity.definition.name
  if (options.fields.length === 0 || new Set(options.fields).size !== options.fields.length) {
    throw new ConfigurationError(`Full-text search of entity "${name}" needs a non-empty list of distinct fields. Fix: pass the searchable fields the index covers.`)
  }
  const columnOf = (field: string): string => {
    const column = entity.columnMap[field]
    if (column === undefined) throw new ConfigurationError(`Full-text search of entity "${name}" names field "${field}", which is not a column of its table. Fix: list only fields of the entity.`)
    return column.name
  }
  const config = options.pgConfig ?? "simple"
  if (!/^[a-z_][a-z0-9_]*$/.test(config)) throw new ConfigurationError(`Full-text search of entity "${name}" has an invalid PostgreSQL configuration "${config}". Fix: use a text search configuration name such as "simple" or "english".`)
  const idField = options.idField ?? "id"
  return {
    table: getTableName(entity.table),
    schema: options.schema ?? ((entity.table as unknown as Record<symbol, unknown>)[Symbol.for("drizzle:Schema")] as string | undefined),
    columns: options.fields.map(columnOf),
    fields: [...options.fields],
    idColumn: columnOf(idField),
    idField,
    config,
  }
}

const qualify = (dialect: FullTextDialect, r: Resolved): string => {
  const quote = quoteFor(dialect)
  return r.schema === undefined ? quote(r.table) : `${quote(r.schema)}.${quote(r.table)}`
}

/** The document a PostgreSQL index and the query must both spell exactly: the covered columns, null as empty, joined by a space. */
function pgDocument(r: Resolved): string {
  const quote = quoteFor("postgres")
  return `to_tsvector('${r.config}', ${r.columns.map((column) => `coalesce(${quote(column)}::text, '')`).join(" || ' ' || ")})`
}

function indexName(table: string, suffix: string): string {
  const name = `${table}_${suffix}`
  if (name.length > MAX_IDENTIFIER) throw new ConfigurationError(`The search index name "${name}" is longer than ${MAX_IDENTIFIER} characters. Fix: shorten the table name.`)
  return name
}

/**
 * The statements that create the full-text index a {@link SearchPort} of this package reads. PostgreSQL: one GIN index over the
 * `to_tsvector` document the query spells. MySQL: a `FULLTEXT` index over the columns, in order. SQLite (D1): an external-content
 * FTS5 table with the triggers that keep it current and a rebuild of what is already stored (the table needs a rowid). Run them
 * through your own migration tool; the framework never changes your tables.
 */
export function fullTextSearchIndexSql(dialect: FullTextDialect, entity: FullTextSearchEntity, options: FullTextIndexOptions): string[] {
  assertDialect(dialect)
  const r = resolve(entity, options)
  const quote = quoteFor(dialect)
  const target = qualify(dialect, r)
  if (dialect === "postgres") return [`CREATE INDEX IF NOT EXISTS ${quote(indexName(r.table, `${r.columns.join("_")}_fts_idx`))} ON ${target} USING GIN (${pgDocument(r)});`]
  if (dialect === "mysql") return [`CREATE FULLTEXT INDEX ${quote(indexName(r.table, `${r.columns.join("_")}_ft_idx`))} ON ${target} (${r.columns.map(quote).join(", ")});`]
  const fts = quote(indexName(r.table, "fts"))
  const list = r.columns.map(quote).join(", ")
  const values = (row: "new" | "old") => r.columns.map((column) => `${row}.${quote(column)}`).join(", ")
  return [
    `CREATE VIRTUAL TABLE IF NOT EXISTS ${fts} USING fts5(${list}, content=${quote(r.table)}, content_rowid='rowid');`,
    `CREATE TRIGGER IF NOT EXISTS ${quote(indexName(r.table, "fts_ai"))} AFTER INSERT ON ${target} BEGIN INSERT INTO ${fts}(rowid, ${list}) VALUES (new.rowid, ${values("new")}); END;`,
    `CREATE TRIGGER IF NOT EXISTS ${quote(indexName(r.table, "fts_ad"))} AFTER DELETE ON ${target} BEGIN INSERT INTO ${fts}(${fts}, rowid, ${list}) VALUES ('delete', old.rowid, ${values("old")}); END;`,
    `CREATE TRIGGER IF NOT EXISTS ${quote(indexName(r.table, "fts_au"))} AFTER UPDATE ON ${target} BEGIN INSERT INTO ${fts}(${fts}, rowid, ${list}) VALUES ('delete', old.rowid, ${values("old")}); INSERT INTO ${fts}(rowid, ${list}) VALUES (new.rowid, ${values("new")}); END;`,
    `INSERT INTO ${fts}(${fts}) VALUES ('rebuild');`,
  ]
}

/** The statements that create the btree index a prefix search (`term%`) needs. D1 needs only an ordinary index on the column (its prefix match is a range). */
export function prefixSearchIndexSql(dialect: FullTextDialect, entity: FullTextSearchEntity, options: Pick<FullTextIndexOptions, "fields" | "schema">): string[] {
  assertDialect(dialect)
  const r = resolve(entity, { ...options, idField: options.fields[0]! })
  const quote = quoteFor(dialect)
  const target = qualify(dialect, r)
  return r.columns.map((column) => {
    const name = quote(indexName(r.table, `${column}_prefix_idx`))
    // `text_pattern_ops` lets a PostgreSQL index serve LIKE 'term%' whatever the database collation is.
    return dialect === "postgres" ? `CREATE INDEX IF NOT EXISTS ${name} ON ${target} (${quote(column)} text_pattern_ops);`
      : dialect === "mysql" ? `CREATE INDEX ${name} ON ${target} (${quote(column)}(191));`
      : `CREATE INDEX IF NOT EXISTS ${name} ON ${target} (${quote(column)});`
  })
}

/** The rows of a driver result: an array, the `rows` of a node-postgres result, or the first element of a mysql2 `[rows, fields]` pair. */
export function driverRows(result: unknown): Record<string, unknown>[] {
  const outer = Array.isArray(result) ? (Array.isArray(result[0]) ? result[0] : result) : (result as { rows?: unknown } | null)?.rows
  return Array.isArray(outer) ? outer as Record<string, unknown>[] : []
}

/** Runs one statement and returns its rows; the adapter knows its driver's result shape. */
export type FullTextRun = (query: SQL) => Promise<readonly Record<string, unknown>[]>

/** FTS5 reads a bare word as syntax: every whitespace-separated word becomes one quoted string, and the strings are ANDed. */
export function fts5MatchExpression(text: string): string {
  return text.split(/\s+/u).filter((word) => word.length > 0).map((word) => `"${word.replaceAll("\"", "\"\"")}"`).join(" ")
}

export function createFullTextSearchPort(dialect: FullTextDialect, entity: FullTextSearchEntity, run: FullTextRun, options: FullTextPortOptions): SearchPort {
  assertDialect(dialect)
  const r = resolve(entity, options)
  const quote = quoteFor(dialect)
  const target = qualify(dialect, r)
  const tenantColumn = options.tenantField === undefined ? undefined : entity.columnMap[options.tenantField]?.name
  if (options.tenantField !== undefined && tenantColumn === undefined) throw new ConfigurationError(`Full-text search of entity "${entity.definition.name}" names tenant field "${options.tenantField}", which is not a column of its table. Fix: name the column that holds the tenant.`)
  if (!options.portKey.trim()) throw new ConfigurationError("A full-text SearchPort needs a portKey. Fix: pass the key the entity's searchStrategy names.")
  const maxResults = resolveNumberSetting("Full-text search maxResults", { default: DEFAULT_MAX_RESULTS, min: 1, max: 10_000 }, options.maxResults)
  const maxQueryBytes = resolveNumberSetting("Full-text search maxQueryBytes", { default: DEFAULT_MAX_QUERY_BYTES, min: 1, max: 65_536 }, options.maxQueryBytes)
  const capability = Object.freeze({
    portKey: options.portKey,
    searchableFields: new Set(r.fields),
    filterableFields: new Set<string>(),
    sortableFields: new Set<string>(),
    consistency: Object.freeze(["strong" as const]),
    maxQueryBytes,
    maxResults,
  })
  const idExpression = sql.raw(`CAST(${quote(r.idColumn)} AS ${dialect === "mysql" ? "CHAR" : "TEXT"})`)
  const ftsTable = dialect === "sqlite" ? quote(indexName(r.table, "fts")) : undefined
  let probed = false

  const noFts5 = () => new ConfigurationError(`Full-text search needs SQLite FTS5, and this database does not provide it. Fix: use a "prefix" or "contains" searchStrategy for "${entity.definition.name}", or run on a database with FTS5.`)
  // Without the FTS5 table (or the module that makes it) a match cannot be served: refuse, never scan the table.
  async function assertSqliteIndex(): Promise<void> {
    if (probed) return
    const index = await run(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${indexName(r.table, "fts")}`)
    if (index.length === 0) throw new ConfigurationError(`Full-text search of "${entity.definition.name}" has no FTS5 table "${indexName(r.table, "fts")}". Fix: create it with fullTextSearchIndexSql("sqlite", ...) in a migration (SQLite and D1 need FTS5 for it).`)
    probed = true
  }

  return Object.freeze({
    capability,
    async search(request: SearchRequest): Promise<SearchResult> {
      validateSearchRequest(capability, request)
      const covered = new Set(r.fields)
      if (request.fields.length !== covered.size || request.fields.some((field) => !covered.has(field))) {
        throw new ValidationError(`Full-text search of "${entity.definition.name}" reads one index over ${r.fields.join(", ")}, so it can search only all of them. Fix: do not deny search on a field of the index to this caller, or declare an index over the fields they may search.`)
      }
      if (tenantColumn !== undefined && request.scope.kind !== "tenant") throw new ValidationError(`Full-text search of "${entity.definition.name}" is tenant-scoped and refuses a ${request.scope.kind} scope. Fix: search under a tenant scope.`)
      const tenant = tenantColumn !== undefined && request.scope.kind === "tenant" ? sql` AND ${sql.raw(quote(tenantColumn))} = ${request.scope.tenantId}` : sql``
      // MySQL's parser refuses some punctuation even in natural-language mode (a lone `*`), so only words reach it.
      const text = dialect === "mysql" ? request.text.replace(/[^\p{L}\p{N}_'\s]/gu, " ") : request.text
      if (text.trim().length === 0) return { hits: [], consistency: request.consistency }
      let rows: readonly Record<string, unknown>[]
      if (dialect === "postgres") {
        const document = sql.raw(pgDocument(r))
        const query = sql`plainto_tsquery(${sql.raw(`'${r.config}'`)}, ${text})`
        rows = await run(sql`SELECT ${idExpression} AS id, ts_rank(${document}, ${query})::float8 AS score FROM ${sql.raw(target)} WHERE ${document} @@ ${query}${tenant} ORDER BY score DESC, id ASC LIMIT ${request.limit}`)
      } else if (dialect === "mysql") {
        const match = sql`MATCH(${sql.raw(r.columns.map(quote).join(", "))}) AGAINST (${text} IN NATURAL LANGUAGE MODE)`
        rows = await run(sql`SELECT ${idExpression} AS id, ${match} AS score FROM ${sql.raw(target)} WHERE ${match}${tenant} ORDER BY score DESC, id ASC LIMIT ${request.limit}`)
      } else {
        await assertSqliteIndex()
        const expression = fts5MatchExpression(text)
        const fts = sql.raw(ftsTable!)
        const id = sql.raw(`CAST(t.${quote(r.idColumn)} AS TEXT)`)
        const tenantOnT = tenantColumn !== undefined && request.scope.kind === "tenant" ? sql` AND t.${sql.raw(quote(tenantColumn))} = ${request.scope.tenantId}` : sql``
        rows = await run(sql`SELECT ${id} AS id, -bm25(${fts}) AS score FROM ${fts} JOIN ${sql.raw(target)} AS t ON t.rowid = ${fts}.rowid WHERE ${fts} MATCH ${expression}${tenantOnT} ORDER BY bm25(${fts}) ASC, id ASC LIMIT ${request.limit}`).catch((error: unknown) => { throw /no such module: fts5/i.test(String((error as Error)?.message ?? error)) ? noFts5() : error })
      }
      if (request.signal?.aborted) throw request.signal.reason ?? new ValidationError("Search request is cancelled")
      return { hits: rows.map((row) => ({ id: String(row.id), score: Number(row.score), fields: {} })), consistency: request.consistency }
    },
  })
}
