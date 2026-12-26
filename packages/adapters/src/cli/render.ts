import type { AdminResult, SchemaApplyResult, SchemaStatusView } from "@xonava/core/admin"
import type { DoctorReport } from "./doctor"
import type { ExplainReport } from "../explain/explain"
import type { ExplainShapesReport } from "../explain/fromShapes"
import type { OpenApiDiff } from "../openapi/diffOpenApi"
import { formatOpenApiDiff } from "../openapi/diffOpenApi"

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

function statusText(view: SchemaStatusView, dryRun: boolean): string {
  const width = Math.max(...view.migrations.map((m) => m.id.length))
  const lines = [`dialect: ${view.dialect}`, `state: ${view.state}`, `domains: ${view.domains.map((d) => `${d.name} (${d.applied ? "applied" : d.selected ? "missing" : "not selected"})`).join(", ")}`, "migrations:", ...view.migrations.map((m) => `  ${m.id.padEnd(width)}  ${m.applied ? "applied" : "pending"}`)]
  if (view.unknown.length > 0) lines.push(`unknown to this version: ${view.unknown.join(", ")}`)
  if (view.columns !== undefined) lines.push(view.columns.ok ? "columns: match the shipped schema" : `columns: differ from the shipped schema: ${view.columns.problem ?? "see the migrations"}`)
  if (dryRun) {
    lines.unshift("dry run: nothing is applied")
    lines.push(!view.canApply ? `apply would be refused: ${view.reason ?? view.state}` : view.state === "adoptable" ? `apply would record the tables of 0.14${view.pending.length === 0 ? "" : ` and run ${view.pending.join(", ")}`}` : view.pending.length === 0 ? "apply would do nothing: every migration is applied" : `apply would run ${view.pending.length} migration(s) in this order: ${view.pending.join(", ")}`)
    if (view.canApply && view.reason !== undefined) lines.push(`note: ${view.reason}`)
  } else if (!view.canApply) lines.push(`apply is refused: ${view.reason ?? view.state}`)
  else if (view.pending.length > 0 || view.state === "adoptable") lines.push("run `xonava migrate apply --yes` to apply the pending migrations")
  return lines.join("\n")
}

function applyText(result: SchemaApplyResult): string {
  const adopted = result.adopted === undefined ? [] : [`recorded the domains this database already held: ${result.adopted.join(", ")}`]
  if (result.applied && result.migrations.length === 0 && adopted.length > 0) return adopted[0]!
  if (result.applied) return result.migrations.length === 0 ? "nothing to apply: every framework migration is already applied" : [...adopted, `applied ${result.migrations.length} migration(s): ${result.migrations.join(", ")}`].join("\n")
  const lines: string[] = [...adopted]
  if (result.failed !== undefined) lines.push(`migration ${result.failed.id} failed: ${result.failed.message}`, "the run stopped there; later migrations were not tried")
  else lines.push(`not applied (${cell(result.reason)})${result.reason === "SCHEMA_LOCKED" ? ": another apply is running against this database" : result.explanation === undefined ? "" : `: ${result.explanation}`}`)
  if (result.migrations.length > 0) lines.push(`applied before the stop: ${result.migrations.join(", ")}`)
  if (result.remaining.length > 0) lines.push(`not applied: ${result.remaining.join(", ")}`)
  return lines.join("\n")
}

/** The text of a doctor run: one line per check, the fix under each failure, then the totals. */
export function renderDoctor(report: DoctorReport): string {
  const mark = { pass: "PASS", fail: "FAIL", skip: "SKIP" } as const
  const lines = ["xonava doctor"]
  for (const check of report.checks) {
    lines.push(`  ${mark[check.status]}  ${check.title}: ${check.detail}`)
    if (check.fix !== undefined) lines.push(`        fix: ${check.fix}`)
  }
  lines.push(`${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped`)
  return lines.join("\n")
}

/** The text an operator reads. `--json` prints the result itself instead. */
export function renderResult(action: string, result: AdminResult, presentation?: "dry-run"): string {
  if (action === "schema.status") return statusText(result as SchemaStatusView, presentation === "dry-run")
  if (action === "schema.apply") return applyText(result as SchemaApplyResult)
  if (isPage(result)) {
    const group = action.split(".")[0]!
    const rows = result.rows as unknown as readonly Row[]
    const body = rows.length === 0 ? "(no rows)" : table(rows, LIST_COLUMNS[group] ?? Object.keys(rows[0]!))
    const next = result.pageInfo.nextCursor === null ? "" : `\nnext page: --cursor ${result.pageInfo.nextCursor}`
    return `${body}${next}`
  }
  const record = result as unknown as Row
  if ("applied" in record) return record.applied === true ? (record.fromVersion === undefined ? "applied" : `applied (version ${cell(record.fromVersion)} -> ${cell(record.toVersion)})`) : `not applied: ${cell(record.reason)}${record.status === undefined ? "" : ` (status ${cell(record.status)})`}`
  if ("deleted" in record && record.dryRun === true) {
    const bounds = Object.entries(record.window as Row).map(([key, value]) => `${key}=${cell(value)}`).join(", ")
    const wouldDelete = record.wouldDelete as number
    const count = record.wouldDeleteCapped === true ? `${wouldDelete.toLocaleString("en-US")} or more` : wouldDelete.toLocaleString("en-US")
    return `dry run: nothing was changed. ${cell(record.target)}: ${count} ${wouldDelete === 1 && record.wouldDeleteCapped !== true ? "row" : "rows"} would be deleted by a real run (window: ${bounds}). The count is a snapshot of the real prune's own selection; rows that change before the real run change what it deletes.`
  }
  if ("deleted" in record) {
    const more = record.moreRemaining === true ? "; more remain, run again" : ""
    return `deleted ${cell(record.deleted)} ${cell(record.target)} in ${cell(record.batches)} batch(es), stopped by ${cell(record.stoppedBy)}${more}${record.error === undefined ? "" : `; error: ${cell(record.error)}`}`
  }
  return Object.entries(record).map(([key, value]) => (key === "children" && Array.isArray(value) ? childLines(value) : `${key}: ${cell(value)}`)).join("\n")
}

/** The text of an explain run: each statement's verdict, then each flagged table with the index that would fix it. No parameter value and no row appears. */
export function renderExplain(report: ExplainReport): string {
  const lines = [`xonava explain (${report.dialect}; a table is meaningful from ${report.minRows} rows)`]
  for (const query of report.queries) {
    const mark = { ok: "OK  ", "full-scan": "SCAN", "not-meaningful": "NOTE", refused: "SKIP", error: "FAIL" }[query.status]
    lines.push(`  ${mark}  ${query.name}${query.shape === undefined ? "" : `: ${query.shape}`}`)
    if (query.message !== undefined) lines.push(`        ${query.message}`)
    for (const finding of query.findings) {
      lines.push(`        ${finding.meaningful ? "full scan" : "not meaningful"}: ${finding.detail}`)
      if (finding.suggestion !== undefined) {
        lines.push(`        fix: ${finding.suggestion.statement}`)
        for (const note of finding.suggestion.notes) lines.push(`             note: ${note}`)
      } else if (finding.meaningful) lines.push("        fix: no filter or order on this table was found to index; if the scan is not intended, add the filter the query is missing")
    }
  }
  lines.push(`${report.fullScans} full scan${report.fullScans === 1 ? "" : "s"}, ${report.notMeaningful} not meaningful, ${report.refused} refused, ${report.errors} failed`)
  return lines.join("\n")
}

export function renderOpenApiDiff(diff: OpenApiDiff): string {
  if (diff.changes.length === 0) return "no changes: the documents describe the same API"
  return `${formatOpenApiDiff(diff)}\n${diff.breaking.length} breaking, ${diff.additive.length} additive`
}

/** The text of an `explain --from` run: each slow statement with its route or operation, then each table it reads whole and the index for it. */
export function renderExplainShapes(report: ExplainShapesReport): string {
  const lines = [`xonava explain --from (${report.dialect}; statements from ${report.slowMs} ms; a table is meaningful from ${report.minRows} rows)`, report.caveat]
  for (const query of report.queries) {
    lines.push("", `${query.status.toUpperCase()} ${query.scope.kind} ${query.scope.key}: ${query.calls} calls, max ${Math.round(query.maxMs)} ms`, `  ${query.shape}`)
    if (query.message !== undefined) lines.push(`  ${query.message}`)
    for (const finding of query.findings) {
      lines.push(`  ${finding.detail}`)
      const suggestion = finding.suggestion
      if (suggestion === undefined) continue
      lines.push(`  table ${finding.table}; filter columns: ${suggestion.filterColumns.join(", ") || "none"}; order columns: ${suggestion.orderColumns.join(", ") || "none"}`, `  suggested index (not applied): ${suggestion.statement}`)
      for (const note of suggestion.notes) lines.push(`  note: ${note}`)
    }
  }
  lines.push("", `${report.queries.length} planned, ${report.skipped} below the threshold, ${report.fullScans} full scans, ${report.errors} not planned.`)
  return lines.join("\n")
}
