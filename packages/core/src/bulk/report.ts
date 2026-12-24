import type { BulkRowError } from "./targets"

/** Row errors as they are kept in a job checkpoint: `[row, code, column?]`. */
export type BulkErrorEntry = readonly [number, string] | readonly [number, string, string]

/** Keeps the errors of a checkpoint well inside its size limit. */
export const MAX_BULK_ERROR_BYTES = 40 * 1024

export interface BulkImportCounts {
  created: number
  updated: number
  failed: number
}

/** The state of an import job, kept in its progress checkpoint. It is the whole state: there is no bulk table. */
export interface BulkImportCheckpoint extends BulkImportCounts {
  readonly v: 1
  /** The last data row that is finished, and the byte after it. */
  row: number
  offset: number
  errors: BulkErrorEntry[]
  errorBytes: number
  errorsTruncated: boolean
  totalRows?: number
  /** The plan of the row after `row`, saved before it is written. */
  /** Every row is done; the source file may be gone. */
  complete?: boolean
  pending?: { readonly row: number; readonly action: "create" | "update"; readonly id?: string; readonly version?: number }
}

export function emptyImportCheckpoint(): BulkImportCheckpoint {
  return { v: 1, row: 0, offset: 0, created: 0, updated: 0, failed: 0, errors: [], errorBytes: 0, errorsTruncated: false }
}

export function addRowError(checkpoint: BulkImportCheckpoint, error: BulkRowError, maxErrors: number): void {
  checkpoint.failed += 1
  const entry: BulkErrorEntry = error.column === undefined ? [error.row, error.code] : [error.row, error.code, error.column]
  const size = JSON.stringify(entry).length + 1
  if (checkpoint.errors.length >= maxErrors || checkpoint.errorBytes + size > MAX_BULK_ERROR_BYTES) {
    checkpoint.errorsTruncated = true
    return
  }
  checkpoint.errors.push(entry)
  checkpoint.errorBytes += size
}

const MESSAGES: Readonly<Record<string, string>> = {
  VALIDATION_ERROR: "The row is not valid",
  FORBIDDEN: "You may not write this row",
  NOT_FOUND: "No row you can change matches the key",
  CONFLICT: "The row conflicts with an existing or changed row",
  AMBIGUOUS_KEY: "More than one row matches the key",
}

export function bulkRowMessage(code: string): string {
  return MESSAGES[code] ?? "The row was refused"
}

/** The report as NDJSON, one object per refused row. It carries no cell value. */
export function bulkErrorReport(checkpoint: Pick<BulkImportCheckpoint, "errors" | "errorsTruncated">): string {
  const lines = checkpoint.errors.map(([row, code, column]) => JSON.stringify({ row, ...(column === undefined ? {} : { column }), code, message: bulkRowMessage(code) }))
  if (checkpoint.errorsTruncated) lines.push(JSON.stringify({ truncated: true, message: "More rows failed than the report keeps" }))
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`
}
