import { resolveNumberSetting } from "@xonava/core/domain"
import { lexSql, type SqlToken } from "../query-monitor/lexer"
import type { QueryShapeFile, RecordedShape } from "../query-monitor/shapeFile"
import type { DatabaseInspector } from "./inspector"
import { EXPLAIN_MIN_ROWS_RULE, findingsOf, safeCode, type ExplainFinding, type ExplainQueryStatus } from "./explain"
import { isBounded } from "./planReaders"

export interface ExplainShapeReport {
  readonly scope: RecordedShape["scope"]
  readonly shape: string
  readonly calls: number
  readonly maxMs: number
  readonly meanMs: number
  readonly status: ExplainQueryStatus
  readonly findings: readonly ExplainFinding[]
  readonly plan?: string
  readonly message?: string
}

export interface ExplainShapesReport {
  readonly dialect: string
  readonly minRows: number
  readonly slowMs: number
  /** What the plans rest on: no value was recorded, so none is used. */
  readonly caveat: string
  readonly queries: readonly ExplainShapeReport[]
  /** Recorded statements faster than `slowMs`, which were not planned. */
  readonly skipped: number
  readonly fullScans: number
  readonly notMeaningful: number
  readonly errors: number
}

export interface ExplainShapesInput {
  readonly inspector: DatabaseInspector
  readonly file: QueryShapeFile
  /** Plan the statements whose slowest run took at least this long. Default: the file's own threshold. */
  readonly slowMs?: number
  readonly minRows?: number
  readonly signal?: AbortSignal
}

const CAVEATS = {
  postgres: "Plans are generic plans (made without parameter values), so a plan for a particular value can differ.",
  mysql: "Plans use the probe value '1' for every parameter (1 for LIMIT and OFFSET), so a plan for a real value can differ.",
  sqlite: "Plans are made without the recorded values; SQLite plans do not depend on them.",
} as const

/** The statement as the planner can read it: placeholders written for the dialect, and no row lock. */
function plannableSql(shape: string, dialect: RecordedShape["dialect"]): { sql: string; params: readonly unknown[] } {
  const tokens = lexSql(shape, { dialect, questionIsParam: true }).tokens
  const word = (token: SqlToken | undefined): string => token?.kind === "word" ? token.text.toLowerCase() : ""
  const params: unknown[] = []
  let sql = ""
  let locking: number | undefined
  let depth = 0
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (token.text === "(") depth += 1
    else if (token.text === ")") depth -= 1
    // A locking clause runs to the end of its own query: it changes no access path, and a read-only transaction refuses it.
    if (locking !== undefined) { if (depth >= locking) continue; locking = undefined }
    if ((word(token) === "for" && ["update", "share", "no", "key"].includes(word(tokens[i + 1]))) || (word(token) === "lock" && word(tokens[i + 1]) === "in")) { locking = depth; continue }
    let text = token.text
    if (token.kind === "param") {
      const previous = word(tokens[i - 1])
      params.push(dialect !== "postgres" && (previous === "limit" || previous === "offset") ? 1 : "1")
      text = dialect === "postgres" ? `$${params.length}` : "?"
      // `?+` stands for a list of any length: one member plans it.
      const next = tokens[i + 1]
      if (next?.text.startsWith("+") === true && !next.gap) { i += 1; text += next.text.slice(1) }
    }
    sql += token.gap && sql !== "" ? ` ${text}` : text
  }
  return { sql, params }
}

/**
 * Plans the slow statements of a recorded shape file and names, for each table read whole, the route or operation that does so, its
 * filter and order columns and the index that would serve it. It only reads and never runs a statement; advice, no schema change.
 */
export async function runExplainShapes(input: ExplainShapesInput): Promise<ExplainShapesReport> {
  const minRows = resolveNumberSetting("minRows", EXPLAIN_MIN_ROWS_RULE, input.minRows)
  const slowMs = input.slowMs ?? input.file.slowMs
  const slow = input.file.queries.filter((query) => query.maxMs >= slowMs).sort((a, b) => b.totalMs - a.totalMs)
  const reports: ExplainShapeReport[] = []
  const aborted = (): boolean => input.signal?.aborted === true
  for (const query of slow) {
    if (aborted()) throw Object.assign(new Error("explain was interrupted"), { name: "AbortError" })
    const about = { scope: query.scope, shape: query.shape, calls: query.calls, maxMs: query.maxMs, meanMs: query.calls > 0 ? query.totalMs / query.calls : 0 }
    if (query.dialect !== input.inspector.dialect) {
      reports.push({ ...about, status: "error", findings: [], message: `The statement was recorded on ${query.dialect} and the inspector reads ${input.inspector.dialect}. Fix: point project.inspector at the database the shapes were recorded on.` })
      continue
    }
    try {
      const { sql, params } = plannableSql(query.shape, query.dialect)
      if (query.dialect === "postgres" && input.inspector.explainGeneric === undefined) {
        reports.push({ ...about, status: "error", findings: [], message: "The inspector cannot make a generic plan. Fix: use createPgInspector(pool), or give your inspector an explainGeneric method." })
        continue
      }
      const plan = query.dialect === "postgres" ? await input.inspector.explainGeneric!(sql, params.length) : await input.inspector.explain(sql, params)
      const { status, findings } = await findingsOf(input.inspector, query.shape, plan, isBounded(query.shape), minRows)
      reports.push({ ...about, status, findings, plan: plan.text })
    } catch (error) {
      if (aborted()) throw error
      const code = safeCode(error)
      reports.push({ ...about, status: "error", findings: [], message: `The database could not plan this statement${code === undefined ? "" : ` (${code})`}. Fix: check that the schema still has its tables and columns; the driver's message is not shown because it can quote a value.` })
    }
  }
  return {
    dialect: input.inspector.dialect, minRows, slowMs, caveat: CAVEATS[input.inspector.dialect], queries: reports,
    skipped: input.file.queries.length - slow.length,
    fullScans: reports.reduce((sum, report) => sum + report.findings.filter((finding) => finding.meaningful).length, 0),
    notMeaningful: reports.reduce((sum, report) => sum + report.findings.filter((finding) => !finding.meaningful).length, 0),
    errors: reports.filter((report) => report.status === "error").length,
  }
}
