import { frameworkIndexNames, frameworkIndexTables } from "../migrate/frameworkIndexes"
import { mysqlCursorSortIndexSql, pgCursorSortIndexSql, type CursorSortIndexEntity } from "../drizzle-shared/cursorSortIndexes"
import { fullTextSearchIndexSql, prefixSearchIndexSql, type FullTextIndexOptions, type FullTextSearchEntity } from "../drizzle-shared/fullTextSearch"
import type { DatabaseInspector } from "../explain/inspector"
import type { DoctorCheck } from "./doctor"

/** A searchable entity: the fields one index covers, and which kind of search the application runs on them. */
export interface DoctorSearch extends Pick<FullTextIndexOptions, "fields" | "schema" | "pgConfig" | "idField"> {
  readonly entity: FullTextSearchEntity
  /** `full-text` (the default) needs the full-text index; `prefix` the btree index of a `term%` match; `both` needs both. */
  readonly kind?: "full-text" | "prefix" | "both"
}

export interface DoctorIndexInput {
  readonly inspector: DatabaseInspector
  readonly cursorEntities: readonly CursorSortIndexEntity[]
  readonly searches: readonly DoctorSearch[]
}

const pass = (id: string, title: string, detail: string): DoctorCheck => ({ id, title, status: "pass", detail })
const fail = (id: string, title: string, detail: string, fix: string): DoctorCheck => ({ id, title, status: "fail", detail, fix })
const skip = (id: string, title: string, detail: string): DoctorCheck => ({ id, title, status: "skip", detail })

const MIGRATION_DIALECT = { postgres: "postgres", mysql: "mysql", sqlite: "d1" } as const

/** The index or table a generated statement creates: its name, so the live catalog can be asked for it. Triggers and rebuilds create none. */
const CREATED = /^CREATE\s+(?:UNIQUE\s+|FULLTEXT\s+)?(?:INDEX|VIRTUAL\s+TABLE)\s+(?:IF\s+NOT\s+EXISTS\s+)?"?`?([\w]+)"?`?/i

/** The table (and schema, when the statement names one) a generated `CREATE INDEX ... ON` is about. */
const ON = /\bON\s+(?:["`]?(\w+)["`]?\.)?["`]?(\w+)/i

interface Wanted { readonly what: string; readonly name: string; readonly statements: readonly string[]; readonly table: string | undefined; readonly schema: string | undefined }

/** One index to look for, and the table it is on: `schema` only when the statement or the configuration names one. */
export interface IndexTarget { readonly name: string; readonly table: string; readonly schema?: string }

export function frameworkIndexTargets(dialect: DatabaseInspector["dialect"], schema?: string, domains?: readonly string[]): readonly IndexTarget[] {
  return [...frameworkIndexTables(MIGRATION_DIALECT[dialect], domains)].map(([name, table]) => ({ name, table, ...(schema === undefined ? {} : { schema }) }))
}

/**
 * The index names that exist, each asked in the schema of its own table (once per table), so a table outside the search path is not
 * reported as unindexed. An inspector without a per-table lookup, and SQLite (one schema), answers from its whole catalog.
 */
export async function presentIndexes(inspector: DatabaseInspector, targets: readonly IndexTarget[]): Promise<ReadonlySet<string>> {
  const lookup = inspector.dialect === "sqlite" ? undefined : inspector.indexNamesOn?.bind(inspector)
  if (lookup === undefined) return inspector.objectNames()
  const tables = new Map<string, Promise<ReadonlySet<string>>>()
  const found = new Set<string>()
  for (const target of targets) {
    const key = JSON.stringify([target.schema ?? null, target.table])
    const names = tables.get(key) ?? lookup(target.table, target.schema)
    tables.set(key, names)
    if ((await names).has(target.name)) found.add(target.name)
  }
  return found
}

export function checkFrameworkIndexes(inspector: DatabaseInspector, names: ReadonlySet<string>, domains?: readonly string[]): DoctorCheck {
  const title = "Framework indexes are present"
  const expected = frameworkIndexNames(MIGRATION_DIALECT[inspector.dialect], domains)
  const missing = [...expected].filter(([name]) => !names.has(name))
  if (missing.length === 0) return pass("framework-indexes", title, `all ${expected.size} indexes the shipped migrations create exist`)
  const shown = missing.slice(0, 8).map(([name, migration]) => `${name} (${migration})`).join(", ")
  return fail("framework-indexes", title, `${missing.length} of ${expected.size} framework indexes are missing: ${shown}${missing.length > 8 ? ", ..." : ""}. Queries that relied on them read whole tables`, "Run `xonava migrate apply --yes` if migrations are pending; otherwise recreate each index from the migration file that names it (migrations/<dialect>/<migration>.sql in @xonava/adapters).")
}

function wantedIndexes(input: DoctorIndexInput): readonly Wanted[] {
  const { inspector } = input
  const wanted: Wanted[] = []
  const add = (what: string, statements: readonly string[]) => {
    for (const statement of statements) {
      const name = CREATED.exec(statement)?.[1]
      const on = ON.exec(statement)
      if (name !== undefined) wanted.push({ what, name: name.toLowerCase(), statements: statements.filter((candidate) => candidate !== ""), schema: on?.[1], table: on?.[2] })
    }
  }
  for (const entity of input.cursorEntities) {
    const statements = inspector.dialect === "postgres" ? pgCursorSortIndexSql(entity) : inspector.dialect === "mysql" ? mysqlCursorSortIndexSql(entity) : []
    add(`cursor sort of ${entity.definition.name}`, statements)
  }
  for (const search of input.searches) {
    const options = { fields: search.fields, ...(search.schema === undefined ? {} : { schema: search.schema }), ...(search.pgConfig === undefined ? {} : { pgConfig: search.pgConfig }), ...(search.idField === undefined ? {} : { idField: search.idField }) }
    const kind = search.kind ?? "full-text"
    if (kind !== "prefix") add(`full-text search of ${search.entity.definition.name}`, fullTextSearchIndexSql(inspector.dialect, search.entity, options))
    if (kind !== "full-text") add(`prefix search of ${search.entity.definition.name}`, prefixSearchIndexSql(inspector.dialect, search.entity, options))
  }
  return wanted
}

export function declaredIndexTargets(input: DoctorIndexInput): readonly IndexTarget[] {
  return wantedIndexes(input).flatMap((entry) => (entry.table === undefined ? [] : [{ name: entry.name, table: entry.table, ...(entry.schema === undefined ? {} : { schema: entry.schema }) }]))
}

export function checkDeclaredIndexes(input: DoctorIndexInput, names: ReadonlySet<string>): DoctorCheck[] {
  const wanted = wantedIndexes(input)
  if (wanted.length === 0) return [skip("declared-indexes", "Indexes for cursor sorts and search fields are present", "no entity with a cursor sort on a text field, and no search field, was given in the config module's `project` export")]
  const missing = wanted.filter((entry) => !names.has(entry.name))
  if (missing.length === 0) return [pass("declared-indexes", "Indexes for cursor sorts and search fields are present", `${wanted.length} generated index${wanted.length === 1 ? "" : "es"} exist`)]
  return missing.map((entry, index) => fail(index === 0 ? "declared-indexes" : `declared-indexes.${index + 1}`, "Indexes for cursor sorts and search fields are present", `the index ${entry.name} for the ${entry.what} is missing, so every request that uses it reads and sorts whole tables`, `Add the statement to your migration tool and apply it: ${entry.statements.join(" ")}`))
}

/** Settings that make a failure worse than it needs to be, judged from what the database reports. */
export function checkRiskySettings(inspector: DatabaseInspector, settings: Readonly<Record<string, string>>): DoctorCheck[] {
  const title = "Database settings are safe"
  const problems: { detail: string; fix: string }[] = []
  if (inspector.dialect === "postgres") {
    if (settings.statement_timeout === "0") problems.push({ detail: "statement_timeout is 0 (off): a runaway query holds its connection, and the locks it took, until someone kills it", fix: "Set a timeout for the application role, for example `ALTER ROLE app_user SET statement_timeout = '30s'`, and a longer one only for the migration role." })
    if (settings.idle_in_transaction_session_timeout === "0") problems.push({ detail: "idle_in_transaction_session_timeout is 0 (off): a worker that stops inside a transaction holds its locks and its job lease forever", fix: "Set it for the application role, for example `ALTER ROLE app_user SET idle_in_transaction_session_timeout = '60s'`." })
  } else if (inspector.dialect === "mysql") {
    const mode = (settings.sql_mode ?? "").toUpperCase()
    if (settings.sql_mode !== undefined && !mode.includes("STRICT_TRANS_TABLES") && !mode.includes("STRICT_ALL_TABLES")) problems.push({ detail: "sql_mode has no strict mode: MySQL truncates or rewrites a value that does not fit instead of refusing the write", fix: "Add STRICT_TRANS_TABLES to sql_mode for the application's connections (`SET GLOBAL sql_mode = CONCAT(@@sql_mode, ',STRICT_TRANS_TABLES')` and in the server configuration)." })
    if ((settings.transaction_isolation ?? "").toUpperCase() === "READ-UNCOMMITTED") problems.push({ detail: "transaction_isolation is READ-UNCOMMITTED: a claim or a fence can read a write that is later rolled back", fix: "Set transaction_isolation to REPEATABLE-READ or READ-COMMITTED for the application's connections." })
  } else return [skip("settings", title, "D1 has no settings to judge")]
  if (problems.length === 0) return [pass("settings", title, `${Object.keys(settings).length} ${inspector.dialect} setting${Object.keys(settings).length === 1 ? "" : "s"} checked`)]
  return problems.map((problem, index) => fail(index === 0 ? "settings" : `settings.${index + 1}`, title, problem.detail, problem.fix))
}
