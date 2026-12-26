import { resolveNumberSetting } from "@xonava/core/domain"
import type { DatabaseInspector } from "./inspector"
import { fullScansOf, isBounded, type ReadPlan } from "./planReaders"
import { assertReadOnlyQuery, shapeOf, suggestIndex, UnsafeQueryError } from "./sqlShape"

/** One statement an application declares as its own: a name to report it by, the SQL, and the parameter values the planner should see. */
export interface DeclaredQuery {
  readonly name: string
  readonly sql: string
  /** Values bound to the placeholders. They steer the planner and are never printed. */
  readonly params?: readonly unknown[]
}

export const DEFAULT_EXPLAIN_MIN_ROWS = 1000
export const EXPLAIN_MIN_ROWS_RULE = Object.freeze({ default: DEFAULT_EXPLAIN_MIN_ROWS, min: 1, max: 1_000_000_000 })

export type ExplainQueryStatus = "ok" | "full-scan" | "not-meaningful" | "refused" | "error"

export interface ExplainFinding {
  readonly table: string
  readonly access: "full-scan" | "index-walk"
  /** Whether the table is big enough for the planner's choice to matter. A scan of a small table is a normal plan. */
  readonly meaningful: boolean
  /** Why the finding is not meaningful, or what it would cost; names no value. */
  readonly detail: string
  readonly suggestion?: { readonly columns: readonly string[]; readonly filterColumns: readonly string[]; readonly orderColumns: readonly string[]; readonly statement: string; readonly notes: readonly string[] }
}

export interface ExplainQueryReport {
  readonly name: string
  /** The statement with every literal replaced by `?`; absent for a refused statement. */
  readonly shape?: string
  readonly status: ExplainQueryStatus
  readonly findings: readonly ExplainFinding[]
  /** The plan, one node per line: node type, table, index and estimated rows. */
  readonly plan?: string
  /** A refusal or failure, with its Fix. It never carries a driver message, which can quote a value. */
  readonly message?: string
}

export interface ExplainReport {
  readonly dialect: string
  readonly minRows: number
  readonly queries: readonly ExplainQueryReport[]
  /** Full scans of tables large enough to matter. */
  readonly fullScans: number
  /** Full scans of tables too small for the result to mean anything. */
  readonly notMeaningful: number
  readonly refused: number
  readonly errors: number
}

/** A driver error code that is safe to print (`42P01`, `ER_NO_SUCH_TABLE`, `SQLITE_ERROR`); anything else is not shown. */
export function safeCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : undefined
}

/** The tables a plan reads whole, each with whether the table is big enough to matter and the index that would serve `sql`. */
export async function findingsOf(inspector: DatabaseInspector, sql: string, plan: ReadPlan, bounded: boolean, minRows: number): Promise<{ status: ExplainQueryStatus; findings: ExplainFinding[] }> {
  const findings: ExplainFinding[] = []
  for (const scan of fullScansOf(plan.accesses, { bounded })) {
    const rows = await inspector.countUpTo(scan.table, scan.schema, minRows)
    const meaningful = rows >= minRows
    const suggested = suggestIndex(inspector.dialect, sql, scan.table, scan.schema)
    findings.push({
      table: scan.table, access: scan.kind === "full-scan" ? "full-scan" : "index-walk", meaningful,
      detail: meaningful
        ? `${scan.kind === "full-scan" ? "reads every row of" : "walks the whole index of"} ${scan.table}, which has at least ${minRows} rows`
        : `${scan.table} has fewer than ${minRows} rows, and a planner scans a small table on purpose: this result is not meaningful. Run it against data of production size (or analyze a copy) before acting on it`,
      ...(suggested === undefined || !meaningful ? {} : { suggestion: { columns: suggested.columns, filterColumns: suggested.filterColumns, orderColumns: suggested.orderColumns, statement: suggested.statement, notes: suggested.notes } }),
    })
  }
  return { status: findings.length === 0 ? "ok" : findings.some((finding) => finding.meaningful) ? "full-scan" : "not-meaningful", findings }
}

export interface ExplainInput {
  readonly inspector: DatabaseInspector
  readonly queries: readonly DeclaredQuery[]
  readonly minRows?: number
  readonly signal?: AbortSignal
}

/**
 * Plans every declared statement and reports the ones that read a whole table, with the index that would serve the statement. It only
 * reads: a statement that is not one plain read is refused before a database sees it, the plan is asked for without running the
 * statement (never `EXPLAIN ANALYZE`), and the inspector plans inside a read-only transaction. The report holds names, plan nodes and
 * statement shapes: no parameter value and no row.
 */
export async function runExplain(input: ExplainInput): Promise<ExplainReport> {
  const minRows = resolveNumberSetting("minRows", EXPLAIN_MIN_ROWS_RULE, input.minRows)
  const reports: ExplainQueryReport[] = []
  const seen = new Set<string>()
  const aborted = (): boolean => input.signal?.aborted === true
  for (const query of input.queries) {
    if (aborted()) throw Object.assign(new Error("explain was interrupted"), { name: "AbortError" })
    const name = typeof query.name === "string" && query.name !== "" ? query.name.slice(0, 120) : "(unnamed)"
    if (seen.has(name)) { reports.push({ name, status: "refused", findings: [], message: `Two declared queries are named "${name}". Fix: give each query its own name.` }); continue }
    seen.add(name)
    try { assertReadOnlyQuery(query.sql) } catch (error) {
      if (!(error instanceof UnsafeQueryError)) throw error
      reports.push({ name, status: "refused", findings: [], message: error.message })
      continue
    }
    const shape = shapeOf(query.sql)
    try {
      const plan = await input.inspector.explain(query.sql, query.params ?? [])
      const { status, findings } = await findingsOf(input.inspector, query.sql, plan, isBounded(shape), minRows)
      reports.push({ name, shape, status, findings, plan: plan.text })
    } catch (error) {
      if (aborted()) throw error
      const code = safeCode(error)
      reports.push({ name, shape, status: "error", findings: [], message: `The database could not plan this statement${code === undefined ? "" : ` (${code})`}. Fix: check the statement and its parameters against the schema; the driver's message is not shown because it can quote a value.` })
    }
  }
  const count = (status: ExplainQueryStatus) => reports.filter((report) => report.status === status).length
  return {
    dialect: input.inspector.dialect, minRows, queries: reports,
    fullScans: reports.reduce((sum, report) => sum + report.findings.filter((finding) => finding.meaningful).length, 0),
    notMeaningful: reports.reduce((sum, report) => sum + report.findings.filter((finding) => !finding.meaningful).length, 0),
    refused: count("refused"), errors: count("error"),
  }
}
