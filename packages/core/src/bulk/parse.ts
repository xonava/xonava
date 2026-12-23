import { BulkFileError } from "./errors"

/** Limits enforced while the file is read, so memory does not grow with the size of the file. */
export interface BulkParseLimits {
  readonly maxBytes: number
  readonly maxRowBytes: number
  readonly maxColumns: number
}

export const DEFAULT_BULK_PARSE_LIMITS: BulkParseLimits = Object.freeze({ maxBytes: 100 * 1024 * 1024, maxRowBytes: 64 * 1024, maxColumns: 200 })

export interface CsvRecord {
  readonly cells: readonly string[]
  /** 1-based; the header is record 1. */
  readonly record: number
  /** Bytes of the file up to and including this record's line ending. */
  readonly endOffset: number
}

export interface NdjsonRecord {
  /** The line without its line ending, exactly as written. */
  readonly raw: string
  readonly value: Readonly<Record<string, unknown>>
  readonly record: number
  readonly endOffset: number
}

export type ByteSource = AsyncIterable<Uint8Array> | Iterable<Uint8Array>

const QUOTE = 0x22
const CR = 0x0d
const LF = 0x0a
const BOM = [0xef, 0xbb, 0xbf] as const

/** A growable byte buffer that is reused between fields, never larger than the row limit. */
class Buffered {
  private bytes = new Uint8Array(256)
  length = 0
  push(byte: number): void {
    if (this.length === this.bytes.length) {
      const next = new Uint8Array(this.bytes.length * 2)
      next.set(this.bytes)
      this.bytes = next
    }
    this.bytes[this.length++] = byte
  }
  take(record: number): string {
    const view = this.bytes.subarray(0, this.length)
    this.length = 0
    try {
      // ignoreBOM keeps a U+FEFF that is part of a value; the file's own BOM is removed before decoding.
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(view)
    } catch {
      throw new BulkFileError("BULK_ENCODING", "The file is not valid UTF-8. Fix: save the file as UTF-8 and upload it again", record)
    }
  }
}

/** The bytes of the source with the leading byte order mark removed, each with the count of bytes read so far. */
async function* chunksWithoutBom(source: ByteSource, limits: BulkParseLimits): AsyncGenerator<{ chunk: Uint8Array; start: number }> {
  let read = 0
  let head: number[] | null = []
  for await (const chunk of source) {
    const before = read
    read += chunk.byteLength
    if (read > limits.maxBytes) throw new BulkFileError("BULK_FILE_TOO_LARGE", `The file is larger than ${limits.maxBytes} bytes. Fix: split the file`)
    if (head === null) {
      yield { chunk, start: before }
      continue
    }
    head.push(...chunk.subarray(0, BOM.length - head.length))
    const matches = head.every((byte, index) => byte === BOM[index])
    if (matches && head.length < BOM.length) continue
    const held = head
    head = null
    const all = concat(held.slice(0, before), chunk)
    const skip = matches ? BOM.length : 0
    yield { chunk: all.subarray(skip), start: skip }
  }
  // A file shorter than a BOM that is a prefix of one is still content.
  if (head !== null && head.length > 0) yield { chunk: new Uint8Array(head), start: 0 }
}

function concat(first: readonly number[], second: Uint8Array): Uint8Array {
  if (first.length === 0) return second
  const all = new Uint8Array(first.length + second.length)
  all.set(first)
  all.set(second, first.length)
  return all
}

/** RFC 4180 records, strictly: a quote only opens a field, and only a delimiter or a line ending follows the closing quote. */
export async function* parseCsv(source: ByteSource, options: { readonly delimiter?: string; readonly limits?: Partial<BulkParseLimits> } = {}): AsyncGenerator<CsvRecord> {
  const limits = { ...DEFAULT_BULK_PARSE_LIMITS, ...options.limits }
  const delimiter = assertCsvDelimiter(options.delimiter ?? ",").charCodeAt(0)
  const field = new Buffered()
  let cells: string[] = []
  let record = 1
  let rowBytes = 0
  // start: at the start of a field. plain: in an unquoted field. quoted: inside quotes. closed: after a closing quote (or "").
  let state: "start" | "plain" | "quoted" | "closed" = "start"
  let carriage = false
  let offset = 0
  const malformed = (what: string): BulkFileError => new BulkFileError("BULK_MALFORMED", `${what}. Fix: quote values as RFC 4180 describes`, record)
  const endField = (): void => {
    if (cells.length >= limits.maxColumns) throw new BulkFileError("BULK_TOO_MANY_COLUMNS", `A row has more than ${limits.maxColumns} columns`, record)
    cells.push(field.take(record))
  }
  for await (const { chunk, start } of chunksWithoutBom(source, limits)) {
    for (let index = 0; index < chunk.length; index += 1) {
      const byte = chunk[index]!
      offset = start + index + 1
      if (++rowBytes > limits.maxRowBytes) throw new BulkFileError("BULK_ROW_TOO_LARGE", `A row is larger than ${limits.maxRowBytes} bytes`, record)
      if (state === "quoted") {
        if (byte === QUOTE) state = "closed"
        else field.push(byte)
        continue
      }
      if (carriage && byte !== LF) throw malformed("A carriage return is not followed by a line feed")
      if (byte === LF) {
        endField()
        yield { cells, record, endOffset: offset }
        cells = []
        record += 1
        rowBytes = 0
        state = "start"
        carriage = false
      } else if (byte === CR) {
        carriage = true
      } else if (byte === delimiter) {
        endField()
        state = "start"
      } else if (byte === QUOTE) {
        if (state === "plain") throw malformed("A quote appears inside an unquoted value")
        if (state === "closed") field.push(QUOTE)
        state = "quoted"
      } else {
        if (state === "closed") throw malformed("Text follows a closing quote")
        field.push(byte)
        state = "plain"
      }
    }
  }
  if (state === "quoted") throw malformed("A quoted value is not closed")
  if (carriage) throw malformed("A carriage return is not followed by a line feed")
  // A last row without a line ending.
  if (rowBytes > 0) {
    endField()
    yield { cells, record, endOffset: offset }
  }
}

export function assertCsvDelimiter(delimiter: string): string {
  if (typeof delimiter !== "string" || delimiter.length !== 1 || delimiter.charCodeAt(0) > 0x7e || delimiter === '"' || delimiter === "\r" || delimiter === "\n" || delimiter === "'") {
    throw new BulkFileError("BULK_MALFORMED", "The CSV delimiter must be one ASCII character that is not a quote or a line ending. Fix: use \",\", \";\", \"|\" or a tab")
  }
  return delimiter
}

/** One JSON object per line. A blank line is refused, so that a row number is always a line number. */
export async function* parseNdjson(source: ByteSource, options: { readonly limits?: Partial<BulkParseLimits> } = {}): AsyncGenerator<NdjsonRecord> {
  const limits = { ...DEFAULT_BULK_PARSE_LIMITS, ...options.limits }
  const line = new Buffered()
  let record = 1
  let offset = 0
  const finish = (endOffset: number): NdjsonRecord => {
    let raw = line.take(record)
    if (raw.endsWith("\r")) raw = raw.slice(0, -1)
    let value: unknown
    try {
      value = JSON.parse(raw)
    } catch {
      throw new BulkFileError("BULK_MALFORMED", "A line is not valid JSON. Fix: write one JSON object on each line", record)
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new BulkFileError("BULK_MALFORMED", "A line is not a JSON object. Fix: write one JSON object on each line", record)
    if (Object.keys(value).length > limits.maxColumns) throw new BulkFileError("BULK_TOO_MANY_COLUMNS", `A row has more than ${limits.maxColumns} columns`, record)
    return { raw, value: value as Record<string, unknown>, record, endOffset }
  }
  for await (const { chunk, start } of chunksWithoutBom(source, limits)) {
    for (let index = 0; index < chunk.length; index += 1) {
      const byte = chunk[index]!
      offset = start + index + 1
      if (byte === LF) {
        yield finish(offset)
        record += 1
        continue
      }
      line.push(byte)
      if (line.length > limits.maxRowBytes) throw new BulkFileError("BULK_ROW_TOO_LARGE", `A row is larger than ${limits.maxRowBytes} bytes`, record)
    }
  }
  if (line.length > 0) yield finish(offset)
}
