import type { AdminResult } from "@xonava/core/admin"

type Row = Readonly<Record<string, unknown>>

function cell(value: unknown): string {
  if (value === null || value === undefined) return "-"
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}

function table(rows: readonly Row[], columns: readonly string[]): string {
  const cells = rows.map((row) => columns.map((column) => cell(row[column])))
  const widths = columns.map((column, index) => Math.max(column.length, ...cells.map((line) => line[index]!.length)))
  const line = (values: readonly string[]) => values.map((value, index) => value.padEnd(widths[index]!)).join("  ").trimEnd()
  return [line(columns), ...cells.map(line)].join("\n")
}

const LIST_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  jobs: ["id", "jobType", "status", "attempts", "maxAttempts", "scope", "tenantId", "createdAt", "lastError"],
  workflows: ["id", "workflowType", "workflowVersion", "status", "currentStep", "parentId", "revision", "updatedAt"],
  outbox: ["messageId", "scopeId", "eventType", "state", "attempt", "nextAttemptAt", "publishedAt"],
}

function childLines(children: readonly unknown[]): string {
  if (children.length === 0) return "children: -"
  return ["children:", ...children.map((child) => {
    const c = child as Row
    return `  ${cell(c.key)}  ${cell(c.id)}  ${cell(c.status)}${c.outcome === null || c.outcome === undefined ? "" : ` (${cell(c.outcome)})`}`
  })].join("\n")
}

function isPage(result: AdminResult): result is Extract<AdminResult, { readonly rows: readonly unknown[] }> {
  return typeof result === "object" && result !== null && Array.isArray((result as { rows?: unknown }).rows)
}

/** The text an operator reads. `--json` prints the result itself instead. */
export function renderResult(action: string, result: AdminResult): string {
  if (isPage(result)) {
    const group = action.split(".")[0]!
    const rows = result.rows as unknown as readonly Row[]
    const body = rows.length === 0 ? "(no rows)" : table(rows, LIST_COLUMNS[group] ?? Object.keys(rows[0]!))
    const next = result.pageInfo.nextCursor === null ? "" : `\nnext page: --cursor ${result.pageInfo.nextCursor}`
    return `${body}${next}`
  }
  const record = result as unknown as Row
  if ("applied" in record) return record.applied === true ? (record.fromVersion === undefined ? "applied" : `applied (version ${cell(record.fromVersion)} -> ${cell(record.toVersion)})`) : `not applied: ${cell(record.reason)}${record.status === undefined ? "" : ` (status ${cell(record.status)})`}`
  if ("deleted" in record) {
    const more = record.moreRemaining === true ? "; more remain, run again" : ""
    return `deleted ${cell(record.deleted)} ${cell(record.target)} in ${cell(record.batches)} batch(es), stopped by ${cell(record.stoppedBy)}${more}${record.error === undefined ? "" : `; error: ${cell(record.error)}`}`
  }
  return Object.entries(record).map(([key, value]) => (key === "children" && Array.isArray(value) ? childLines(value) : `${key}: ${cell(value)}`)).join("\n")
}
