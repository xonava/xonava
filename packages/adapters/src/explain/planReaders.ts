/**
 * Reads what PostgreSQL, MySQL and SQLite (D1) say about the plan of one statement, into one shape. It is the single owner of that
 * reading: `xonava explain` and the scale suite (`packages/testing/scale`) both decide "is this a full scan" through it, so the two
 * cannot drift apart. Nothing here talks to a database or looks at a value: the input is the plan a database already returned.
 */

export type PlanDialect = "postgres" | "mysql" | "sqlite"

/**
 * How a statement reaches one table. `full-scan` reads every row. `index-walk` reads the whole index in order: cheap with a `LIMIT`
 * (it stops early), a full read without one. `index-lookup` reads only the entries it needs.
 */
export type PlanAccessKind = "full-scan" | "index-walk" | "index-lookup"

export interface PlanAccess {
  readonly table: string
  readonly schema?: string
  readonly kind: PlanAccessKind
  readonly index: string | null
  /** The planner's estimate of the rows it reads (absent for SQLite, which gives none). */
  readonly estimatedRows?: number
  /** A short phrase naming the access, for a failure message. It names no value. */
  readonly label: string
}

export interface ReadPlan {
  readonly accesses: readonly PlanAccess[]
  /** One line per plan node: node type, table, index, estimated rows. Never a filter, key or parameter value. */
  readonly text: string
}

const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : undefined)

function pgNodes(plan: Record<string, unknown>): Record<string, unknown>[] {
  const children = Array.isArray(plan.Plans) ? plan.Plans as Record<string, unknown>[] : []
  return [plan, ...children.flatMap(pgNodes)]
}

/** The result row of `EXPLAIN (FORMAT JSON)`: `[{ "QUERY PLAN": [{ Plan }] }]`, or the value of that one cell. */
export function readPgPlan(result: unknown): ReadPlan {
  const cell = Array.isArray(result) ? (result[0] as { "QUERY PLAN"?: unknown } | undefined)?.["QUERY PLAN"] : (result as { "QUERY PLAN"?: unknown } | undefined)?.["QUERY PLAN"]
  const root = (Array.isArray(cell) ? (cell[0] as { Plan?: unknown } | undefined)?.Plan : (cell as { Plan?: unknown } | undefined)?.Plan) as Record<string, unknown> | undefined
  if (root === undefined || typeof root !== "object") throw new TypeError("not a PostgreSQL JSON plan")
  const nodes = pgNodes(root)
  const accesses: PlanAccess[] = []
  for (const node of nodes) {
    const type = String(node["Node Type"])
    const table = node["Relation Name"]
    if (typeof table !== "string") continue
    const index = typeof node["Index Name"] === "string" ? node["Index Name"] : null
    const schema = typeof node.Schema === "string" ? node.Schema : undefined
    const estimatedRows = num(node["Plan Rows"])
    // A bitmap heap scan reads what its bitmap index scan child found: that child is the access, so the heap node adds none.
    if (type === "Bitmap Heap Scan") continue
    const kind: PlanAccessKind = type === "Seq Scan" ? "full-scan" : "index-lookup"
    accesses.push({ table, ...(schema === undefined ? {} : { schema }), kind, index, ...(estimatedRows === undefined ? {} : { estimatedRows }), label: kind === "full-scan" ? `Seq Scan on ${table}` : `${type} on ${table}` })
  }
  const text = nodes.map((node) => `${String(node["Node Type"])} ${String(node["Relation Name"] ?? "")} ${String(node["Index Name"] ?? "")} rows=${String(node["Plan Rows"])}`).join("\n")
  return { accesses, text }
}

interface MySqlExplainRow { table: string | null; type: string | null; key: string | null; rows: number | null }

/** The rows of a MySQL `EXPLAIN`. Type `ALL` is a table scan, `index` a walk of a whole index. */
export function readMySqlPlan(rows: readonly MySqlExplainRow[]): ReadPlan {
  const accesses: PlanAccess[] = []
  for (const row of rows) {
    if (row.table === null || row.table === undefined) continue
    const kind: PlanAccessKind = row.type === "ALL" ? "full-scan" : row.type === "index" ? "index-walk" : "index-lookup"
    const estimatedRows = num(row.rows)
    accesses.push({ table: row.table, kind, index: row.key ?? null, ...(estimatedRows === undefined ? {} : { estimatedRows }), label: kind === "index-lookup" ? `${row.type} access of ${row.table}` : `${row.type} scan of ${row.table}` })
  }
  return { accesses, text: rows.map((row) => `${row.table} type=${row.type} key=${row.key} rows=${row.rows}`).join("\n") }
}

/** The `detail` column of SQLite's `EXPLAIN QUERY PLAN`. `SCAN t` with no index is a table scan; `SCAN t USING INDEX` walks an index; `SEARCH` is a lookup. */
export function readSqlitePlan(details: readonly string[]): ReadPlan {
  const accesses: PlanAccess[] = []
  for (const detail of details) {
    // The name ends at whitespace, so it can be split from the rest in one way only: the match stays linear in the length of the line.
    const access = /^(SCAN|SEARCH) (?:TABLE )?(\S+)(?:\s(.*))?$/.exec(detail)
    if (access === null) continue
    const rest = access[3] ?? ""
    const using = /USING (?:COVERING )?(?:INTEGER PRIMARY KEY|(?:AUTOMATIC )?(?:COVERING )?INDEX ([^\s(]\S*))/.exec(rest)
    const kind: PlanAccessKind = access[1] === "SEARCH" ? "index-lookup" : rest.includes("USING") ? "index-walk" : "full-scan"
    accesses.push({ table: access[2]!, kind, index: using?.[1] ?? null, label: detail })
  }
  return { accesses, text: details.join("\n") }
}

export interface FullScanOptions {
  /** Only these tables count (the scale suite's seeded tables). Absent: every table counts. */
  readonly tables?: ReadonlySet<string>
  /** The statement has a `LIMIT`: an ordered index walk stops early, so it is not a full read. */
  readonly bounded: boolean
  /** The scenario states that walking an index in order is the intended plan. */
  readonly allowIndexWalk?: boolean
}

/** The accesses that read a whole table: a table scan, or an index walk with nothing to stop it early. */
export function fullScansOf(accesses: readonly PlanAccess[], options: FullScanOptions): PlanAccess[] {
  return accesses.filter((access) => (options.tables === undefined || options.tables.has(access.table))
    && (access.kind === "full-scan" || (access.kind === "index-walk" && !options.bounded && options.allowIndexWalk !== true)))
}

/** Whether a statement has a `LIMIT` outside string literals. */
export function isBounded(sql: string): boolean { return /\blimit\b/i.test(sql) }
