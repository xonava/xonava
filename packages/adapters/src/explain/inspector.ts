import { readMySqlPlan, readPgPlan, readSqlitePlan, type PlanDialect, type ReadPlan } from "./planReaders"

/**
 * What `xonava explain` and `xonava doctor` ask of a live database, and nothing else. Every method only reads: the plan of one
 * declared statement (never executed), a bounded row count, the names of the indexes, and a few settings. A project hands the command
 * one inspector, built over its own connection, in the config module's `project.inspector`.
 */
export interface DatabaseInspector {
  readonly dialect: PlanDialect
  /** The plan of one statement, planned and not run. Never `EXPLAIN ANALYZE`: a statement is never executed. */
  explain(sql: string, params: readonly unknown[]): Promise<ReadPlan>
  /** PostgreSQL: the generic plan of a statement with `count` placeholders and no values, never run. `explain --from` needs it. */
  explainGeneric?(sql: string, count: number): Promise<ReadPlan>
  /** How many rows `table` has, counted up to `cap` (it reads at most `cap` rows). */
  countUpTo(table: string, schema: string | undefined, cap: number): Promise<number>
  /** The names (lower case) of every index, and on SQLite every table, of the database's own schemas. */
  objectNames(): Promise<ReadonlySet<string>>
  /**
   * The index names of one table, looked up in the schema the table is in: `schema` when given, else the first schema on the search path
   * that holds it (PostgreSQL) or the connection's database (MySQL). A PostgreSQL table outside the search path is looked for in every other
   * schema, and an index counts only if each table of that name has it, so nothing is reported present that may be missing. Optional:
   * without it the caller uses `objectNames`, which D1 (one schema) needs no more than.
   */
  indexNamesOn?(table: string, schema?: string): Promise<ReadonlySet<string>>
  /** The settings `doctor` judges, by name; a setting the database does not have is absent. */
  settings(): Promise<Readonly<Record<string, string>>>
}

const quotePg = (name: string) => `"${name.replaceAll("\"", "\"\"")}"`
const quoteMy = (name: string) => `\`${name.replaceAll("`", "``")}\``
const count = (value: unknown): number => { const n = Number(value); return Number.isFinite(n) ? n : 0 }

/** The part of a node-postgres `Pool` the inspector uses. */
export interface PgInspectorPool {
  connect(): Promise<{ query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; release(): void }>
}

/** PostgreSQL: every call runs in a `READ ONLY` transaction that is always rolled back, so the database itself refuses a write. */
export function createPgInspector(pool: PgInspectorPool): DatabaseInspector {
  const readOnly = async <T>(work: (query: (text: string, values?: unknown[]) => Promise<Record<string, unknown>[]>) => Promise<T>): Promise<T> => {
    const client = await pool.connect()
    try {
      await client.query("BEGIN READ ONLY")
      try { return await work(async (text, values) => (await client.query(text, values)).rows) } finally { await client.query("ROLLBACK") }
    } finally { client.release() }
  }
  return {
    dialect: "postgres",
    explain: (sql, params) => readOnly(async (query) => readPgPlan(await query(`EXPLAIN (VERBOSE, FORMAT JSON) ${sql}`, [...params]))),
    explainGeneric: async (sql, parameters) => {
      const client = await pool.connect()
      const query = async (text: string) => (await client.query(text)).rows
      let prepared = false
      try {
        await query("BEGIN READ ONLY")
        try {
          await query("SET LOCAL statement_timeout = 10000")
          const version = Number((await query("SHOW server_version_num"))[0]?.server_version_num)
          if (version >= 160000) return readPgPlan(await query(`EXPLAIN (GENERIC_PLAN, VERBOSE, FORMAT JSON) ${sql}`))
          // Before 16: a prepared statement planned generically shows the same plan; the planner does not use its NULL arguments.
          await query("SET LOCAL plan_cache_mode = force_generic_plan")
          await query(`PREPARE xonava_explain AS ${sql}`)
          prepared = true
          return readPgPlan(await query(`EXPLAIN (VERBOSE, FORMAT JSON) EXECUTE xonava_explain${parameters === 0 ? "" : `(${new Array<string>(parameters).fill("NULL").join(", ")})`}`))
        } finally {
          await query("ROLLBACK")
          // A prepared statement outlives the rolled back transaction, on this connection.
          if (prepared) await query("DEALLOCATE xonava_explain")
        }
      } finally { client.release() }
    },
    countUpTo: (table, schema, cap) => readOnly(async (query) => count((await query(`SELECT count(*) AS n FROM (SELECT 1 FROM ${schema === undefined ? "" : `${quotePg(schema)}.`}${quotePg(table)} LIMIT ${Math.trunc(cap)}) AS s`))[0]?.n)),
    objectNames: () => readOnly(async (query) => new Set((await query("SELECT indexname FROM pg_indexes WHERE schemaname = ANY (current_schemas(false))")).map((row) => String(row.indexname).toLowerCase()))),
    indexNamesOn: (table, schema) => readOnly(async (query) => {
      const names = async (where: string) => (await query("SELECT indexname FROM pg_indexes WHERE tablename = $1 AND schemaname = $2", [table, where])).map((row) => String(row.indexname).toLowerCase())
      if (schema !== undefined) return new Set(await names(schema))
      // The search path first, in its order; a table found on it is the one an unqualified statement reaches.
      const found = (await query("SELECT schemaname, array_position(current_schemas(false), schemaname::name) AS position FROM pg_tables WHERE tablename = $1 AND schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY position NULLS LAST, schemaname", [table]))
      const schemas = found[0]?.position === null || found[0] === undefined ? found.map((row) => String(row.schemaname)) : [String(found[0].schemaname)]
      const perSchema: string[][] = []
      for (const where of schemas) perSchema.push(await names(where))
      return new Set((perSchema[0] ?? []).filter((name) => perSchema.every((list) => list.includes(name))))
    }),
    settings: () => readOnly(async (query) => Object.fromEntries((await query("SELECT name, setting, unit FROM pg_settings WHERE name IN ('statement_timeout', 'idle_in_transaction_session_timeout', 'lock_timeout', 'default_transaction_isolation')")).map((row) => [String(row.name), String(row.setting)]))),
  }
}

/** The part of a mysql2 `Pool` (promise API) the inspector uses. */
export interface MySqlInspectorPool {
  getConnection(): Promise<{ query(text: string, values?: unknown[]): Promise<unknown>; release(): void }>
}

/** MySQL: every call runs in a `START TRANSACTION READ ONLY` that is always rolled back. */
export function createMySqlInspector(pool: MySqlInspectorPool): DatabaseInspector {
  const rowsOf = (result: unknown): Record<string, unknown>[] => (Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []) as Record<string, unknown>[]
  type Work<T> = (query: (text: string, values?: unknown[]) => Promise<Record<string, unknown>[]>) => Promise<T>
  const rolledBack = async <T>(begin: string, work: Work<T>): Promise<T> => {
    const connection = await pool.getConnection()
    try {
      await connection.query(begin)
      try { return await work(async (text, values) => rowsOf(await connection.query(text, values))) } finally { await connection.query("ROLLBACK") }
    } finally { connection.release() }
  }
  const readOnly = <T>(work: Work<T>): Promise<T> => rolledBack("START TRANSACTION READ ONLY", work)
  return {
    dialect: "mysql",
    explain: async (sql, params) => {
      const plan = async (query: (text: string, values?: unknown[]) => Promise<Record<string, unknown>[]>) => readMySqlPlan(await query(`EXPLAIN ${sql}`, [...params]) as never)
      try { return await readOnly(plan) } catch (error) {
        // MySQL refuses even to plan a write in a read-only transaction. EXPLAIN runs nothing, and the transaction is rolled back.
        if ((error as { code?: unknown }).code !== "ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION" || !/^(?:update|delete|insert|with)\b/i.test(sql)) throw error
        return await rolledBack("START TRANSACTION", plan)
      }
    },
    countUpTo: (table, schema, cap) => readOnly(async (query) => count((await query(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${schema === undefined ? "" : `${quoteMy(schema)}.`}${quoteMy(table)} LIMIT ${Math.trunc(cap)}) AS s`))[0]?.n)),
    objectNames: () => readOnly(async (query) => new Set((await query("SELECT DISTINCT index_name AS n FROM information_schema.statistics WHERE table_schema = DATABASE()")).map((row) => String(row.n ?? row.INDEX_NAME ?? row.index_name).toLowerCase()))),
    indexNamesOn: (table, schema) => readOnly(async (query) => new Set((await query("SELECT DISTINCT index_name AS n FROM information_schema.statistics WHERE table_schema = COALESCE(?, DATABASE()) AND table_name = ?", [schema ?? null, table])).map((row) => String(row.n ?? row.INDEX_NAME).toLowerCase()))),
    settings: () => readOnly(async (query) => {
      const row = (await query("SELECT @@sql_mode AS sql_mode, @@transaction_isolation AS transaction_isolation, @@innodb_lock_wait_timeout AS innodb_lock_wait_timeout"))[0] ?? {}
      return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, String(value)]))
    }),
  }
}

/** The part of a D1 binding the inspector uses. */
export interface D1InspectorDatabase {
  prepare(sql: string): { bind(...values: unknown[]): { all<T = Record<string, unknown>>(): Promise<{ results?: T[] }> }; all<T = Record<string, unknown>>(): Promise<{ results?: T[] }> }
}

/** D1 (SQLite): `EXPLAIN QUERY PLAN` and catalog reads; D1 has no transaction to make read-only, so the statement gate is the guard. */
export function createD1Inspector(db: D1InspectorDatabase): DatabaseInspector {
  const all = async (sql: string, params: readonly unknown[] = []): Promise<Record<string, unknown>[]> => ((params.length === 0 ? await db.prepare(sql).all() : await db.prepare(sql).bind(...params).all()).results ?? []) as Record<string, unknown>[]
  return {
    dialect: "sqlite",
    explain: async (sql, params) => readSqlitePlan((await all(`EXPLAIN QUERY PLAN ${sql}`, params)).map((row) => String(row.detail))),
    countUpTo: async (table, _schema, cap) => count((await all(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${quotePg(table)} LIMIT ${Math.trunc(cap)})`))[0]?.n),
    objectNames: async () => new Set((await all("SELECT name FROM sqlite_master WHERE type IN ('index', 'table')")).map((row) => String(row.name).toLowerCase())),
    settings: async () => ({}),
  }
}
