import { ValidationError } from "../domain/errors"
import type { ObjectStore } from "../object-store/objectStore"
import { createSha256 } from "../serialization/sha256"
import { unguardCsvFormula } from "./csvWrite"
import type { BulkDefinition, BulkImportDefinition } from "./definition"
import { BulkFileError } from "./errors"
import { assertCsvDelimiter, parseCsv, parseNdjson, type ByteSource } from "./parse"

export type BulkFormat = "csv" | "ndjson"

export interface BulkFileOptions {
  readonly format: BulkFormat
  /** CSV only; `,` by default. */
  readonly delimiter?: string
  /** CSV only: remove the quote that an export puts before a formula. On by default. */
  readonly formulaGuard?: boolean
}

export interface BulkRow {
  /** 1-based data row; a CSV header is not counted. */
  readonly row: number
  readonly endOffset: number
  /** The values by field name, with CSV text converted to the field's type. */
  readonly values: Readonly<Record<string, unknown>>
}

export function assertBulkFileOptions(options: BulkFileOptions): BulkFileOptions {
  if (options.format !== "csv" && options.format !== "ndjson") throw new ValidationError("format must be csv or ndjson")
  if (options.delimiter !== undefined) {
    if (options.format !== "csv") throw new ValidationError("delimiter applies to CSV only")
    assertCsvDelimiter(options.delimiter)
  }
  return options
}

const NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/

/** CSV carries text only. Text that does not spell the field's type stays text, so validation refuses it. */
function fromCsv(type: string, text: string): unknown {
  if ((type === "number" || type === "integer") && NUMBER.test(text)) return Number(text)
  if (type === "boolean" && (text === "true" || text === "false")) return text === "true"
  if (type === "json") {
    try {
      return JSON.parse(text) as unknown
    } catch {
      return text
    }
  }
  return text
}

/** Refuses a column that is unknown, repeated or required and absent. The names come from the file, so they are not repeated back. */
function assertColumns(definition: BulkImportDefinition, columns: readonly string[], row?: number): void {
  const unknown = columns.findIndex((column) => !definition.fields.includes(column))
  if (unknown >= 0) throw new BulkFileError("BULK_COLUMNS", `Column ${unknown + 1} is not importable. Fix: use only ${definition.fields.join(", ")}`, row)
  if (new Set(columns).size !== columns.length) throw new BulkFileError("BULK_COLUMNS", "A column appears twice. Fix: keep one of them", row)
  const missing = definition.required.filter((field) => !columns.includes(field))
  if (missing.length > 0) throw new BulkFileError("BULK_COLUMNS", `The columns ${missing.join(", ")} are missing. Fix: add them`, row)
}

/** The rows of an import file, checked for structure, columns and the row limit as they are read. */
export async function* readBulkRows(definition: BulkDefinition, source: ByteSource, options: BulkFileOptions): AsyncGenerator<BulkRow> {
  const rules = definition.import
  if (!rules) throw new ValidationError(`Import is not enabled for ${definition.moduleKey}`)
  assertBulkFileOptions(options)
  const limits = { maxBytes: rules.maxBytes, maxRowBytes: rules.maxRowBytes }
  const tooMany = (row: number): void => {
    if (row > rules.maxRows) throw new BulkFileError("BULK_TOO_MANY_ROWS", `The file has more than ${rules.maxRows} rows. Fix: split the file`, row)
  }
  if (options.format === "ndjson") {
    for await (const record of parseNdjson(source, { limits })) {
      tooMany(record.record)
      assertColumns(rules, Object.keys(record.value), record.record)
      yield { row: record.record, endOffset: record.endOffset, values: record.value }
    }
    return
  }
  let header: readonly string[] | undefined
  for await (const record of parseCsv(source, { limits, ...(options.delimiter === undefined ? {} : { delimiter: options.delimiter }) })) {
    if (!header) {
      assertColumns(rules, record.cells)
      header = record.cells
      continue
    }
    const row = record.record - 1
    tooMany(row)
    if (record.cells.length !== header.length) throw new BulkFileError("BULK_MALFORMED", `A row has ${record.cells.length} values for ${header.length} columns. Fix: give each row one value for each column`, row)
    const values: Record<string, unknown> = {}
    for (const [index, column] of header.entries()) {
      const cell = record.cells[index]!
      const text = options.formulaGuard === false ? cell : unguardCsvFormula(cell)
      // An empty cell means "no value": the column is left out of the row.
      if (text !== "") values[column] = fromCsv(definition.entity.fields[column]!.type, text)
    }
    yield { row, endOffset: record.endOffset, values }
  }
  if (!header) throw new BulkFileError("BULK_COLUMNS", "The file has no header row. Fix: put the column names on the first line")
}

export interface BulkObjectReference {
  readonly key: string
  readonly version?: string
}

export async function* objectChunks(store: ObjectStore, reference: BulkObjectReference, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const found = await store.get({ ...reference, ...(signal ? { signal } : {}) })
  if (!found) throw new BulkSourceChangedError()
  if (found.body instanceof Uint8Array) {
    yield found.body
    return
  }
  const reader = found.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      yield value
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

export class BulkSourceChangedError extends ValidationError {
  constructor() {
    super("The source file is missing or changed since it was uploaded. Fix: upload it again and start a new import")
  }
}

/** The same bytes as `source`, with their hash compared at the end. */
export async function* pinned(source: AsyncIterable<Uint8Array>, sha256: string): AsyncGenerator<Uint8Array> {
  const hash = createSha256()
  for await (const chunk of source) {
    hash.update(chunk)
    yield chunk
  }
  if (hash.digestHex() !== sha256) throw new BulkSourceChangedError()
}
