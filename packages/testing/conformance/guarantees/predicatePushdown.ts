/**
 * `predicate.pushdownEquivalence`: the rows an adapter's repository returns for a predicate are exactly the rows the core
 * oracle (`evaluatePredicate`, over the full rows) admits.
 *
 * The scenario drives the REAL repository API (`findMany` with and without a projection that omits the predicate fields,
 * `findOneWhere`, `countUpTo`) over a business table the suite created on the shipped-migration database. The dataset is
 * loaded through `repository.insert`, every row is read back to prove what was stored, and each predicate's expected id set
 * is whatever `evaluatePredicate` admits over those stored rows. Three sources of predicates:
 *
 * - every applicable vector of `conformance/vectors/predicate-semantics.json`, run against each column kind that can hold the
 *   vector's record value (a vector whose value the dialect cannot store is skipped, with the recorded reason);
 * - the seeded, deterministic generated corpus of `integration/shared/predicateParity.ts` (at least 1000 predicates);
 * - hand-written adversarial predicates: text (case, Unicode, trailing spaces, LIKE metacharacters), numbers (NaN, +/-Infinity,
 *   -0, decimals against doubles, integers past 2^53), instants (millisecond precision, sub-millisecond literals, offsets,
 *   the limits of each temporal type).
 *
 * A predicate the compiler refuses with a ConfigurationError at compile time is allowed only when the dialect declares that
 * refusal (`expectedRefusals`); it must never fall back to filtering in memory, so a refusal admits nothing silently.
 */
import { expect } from "vitest"
import { ConfigurationError, Predicate, ValidationError, evaluatePredicate, type PredicateNode } from "@xonava/core/domain"
import { validateQueryPlan } from "@xonava/core/query"
import type { UnversionedEntityDescriptor, UnversionedRepository } from "@xonava/core/persistence"
import { loadConformanceVectors } from "../../src/spec/conformanceVectors.js"
import { PARITY_ITERATIONS, PARITY_SEED, parityDataset, predicateGenerator } from "../../integration/shared/predicateParity.js"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

/** `dec` is an exact decimal of at most 15 digits; `decw` (PostgreSQL, MySQL) is a wider one, whose number comparisons are refused. */
export type PushdownColumn = "t" | "tn" | "i" | "bi" | "dec" | "decw" | "dbl" | "b" | "ts" | "ts2"
export const PUSHDOWN_COLUMNS: readonly PushdownColumn[] = ["t", "tn", "i", "bi", "dec", "decw", "dbl", "b", "ts", "ts2"]

/** A row as the adapter hydrates it (decimals as numbers, as entities do; bigint columns as bigint where the driver has them). */
export type PushdownRow = { id: number } & Partial<Record<PushdownColumn, unknown>>

export function pushdownEntity(columns: readonly PushdownColumn[]): UnversionedEntityDescriptor<PushdownRow> {
  const type: Record<PushdownColumn, "string" | "integer" | "decimal" | "number" | "boolean" | "datetime"> = {
    t: "string", tn: "string", i: "integer", bi: "integer", dec: "decimal", decw: "decimal", dbl: "number", b: "boolean", ts: "datetime", ts2: "datetime",
  }
  return {
    name: "PredicatePushdownRow",
    primaryKey: "id",
    fields: { id: { type: "integer" }, ...Object.fromEntries(columns.map(column => [column, { type: type[column], ...(column === "t" ? {} : { nullable: true }) }])) },
  } as UnversionedEntityDescriptor<PushdownRow>
}

export interface PredicatePushdownDriver {
  /** The adapter's repository over the business table, obtained from its persistence provider. */
  readonly repository: UnversionedRepository<PushdownRow, number>
  /** Which of the columns the dialect's table has. `t` (NOT NULL text) and `id` always exist. */
  readonly columns: readonly PushdownColumn[]
  /** The driver-facing form of a value written through the repository (decimals as strings, bigint where the column is a bigint). */
  encode(column: PushdownColumn, value: unknown): unknown
  /**
   * Dialects with a decimal column wider than a double holds exactly (`decw`): the count of rows whose `decw` the database itself
   * finds equal to the number, by a raw exact-decimal comparison. Proves what the refused comparison would have answered.
   */
  rawExactDecimalCount?(literal: number): Promise<number>
  /** Empties the business table. */
  clear(): Promise<void>
  /**
   * What this dialect cannot store faithfully through its driver, as rules over the written value. A cell is skipped exactly when
   * a rule for its column holds (a stored value that is rejected or reads back different), so a rule that is stale, or a value
   * that is silently mis-stored, fails the scenario.
   */
  readonly unstorable: readonly { readonly column: PushdownColumn; readonly why: string; readonly when: (value: unknown) => boolean }[]
  /** The predicate-semantics vectors none of whose columns can store the record value: the exact set. */
  readonly unstorableVectors: readonly string[]
  /**
   * Refusals the compiler is allowed to make (ConfigurationError at compile time): the error message, and the predicates it may
   * refuse. A refusal outside this list fails the scenario.
   */
  readonly expectedRefusals?: readonly { readonly message: RegExp; readonly when: (predicate: PredicateNode) => boolean }[]
}

type Cell = { readonly column: PushdownColumn; readonly value: unknown }
const NO_VALUE = Symbol("noValue")

const encodeKey = (value: unknown): string => {
  if (value === null || value === undefined) return "null"
  if (typeof value === "bigint") return `big:${value}`
  if (typeof value === "number") return Object.is(value, -0) ? "num:-0" : `num:${value}`
  if (value instanceof Date) return `date:${value.getTime()}`
  return `${typeof value}:${String(value)}`
}

function describe(value: unknown): string {
  if (typeof value === "bigint") return `${value}n`
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString()
  if (typeof value === "number" && (Number.isNaN(value) || !Number.isFinite(value) || Object.is(value, -0))) return Object.is(value, -0) ? "-0" : String(value)
  return JSON.stringify(value)
}

function show(node: PredicateNode): string {
  return JSON.stringify(node, (_key, value) => (typeof value === "bigint" ? `${value}n` : typeof value === "number" && !Number.isFinite(value) ? String(value) : value))
}

/** Decodes the vector tags for values JSON cannot express (see the vector file's description). */
function decode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decode)
  if (value === null || typeof value !== "object") return value
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length === 1 && record.$nan === true) return Number.NaN
  if (keys.length === 1 && typeof record.$date === "string") return new Date(record.$date)
  if (keys.length === 1 && (record.$inf === "+" || record.$inf === "-")) return record.$inf === "+" ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY
  if (keys.length === 1 && record.$negzero === true) return -0
  if (keys.length === 1 && typeof record.$bigint === "string") return BigInt(record.$bigint)
  return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, decode(item)]))
}

function fieldsOf(node: PredicateNode, into = new Set<string>()): Set<string> {
  if (node.kind === "condition") into.add(node.field)
  else if (node.kind === "not") fieldsOf(node.filter, into)
  else if (node.kind === "and" || node.kind === "or") for (const child of node.filters) fieldsOf(child, into)
  return into
}

function renameFields(node: PredicateNode, mapping: ReadonlyMap<string, string>): PredicateNode {
  if (node.kind === "condition") return { ...node, field: mapping.get(node.field) ?? node.field }
  if (node.kind === "not") return { kind: "not", filter: renameFields(node.filter, mapping) }
  if (node.kind === "and" || node.kind === "or") return { kind: node.kind, filters: node.filters.map(child => renameFields(child, mapping)) }
  return node
}

/** Whether a stored-and-read-back value is the value that was written. -0 and 0 are the same number for every comparison. */
function same(column: PushdownColumn, written: unknown, read: unknown): boolean {
  if (written === null || written === undefined) return read === null || read === undefined
  if (read === null || read === undefined) return false
  if (written instanceof Date) return read instanceof Date && read.getTime() === written.getTime()
  if (column === "bi") return (typeof read === "bigint" || (typeof read === "number" && Number.isSafeInteger(read))) && BigInt(read) === written
  if (typeof written === "number") return typeof read === "number" && (written === read || (Number.isNaN(written) && Number.isNaN(read)))
  return written === read
}

/** The column kinds that can hold a record value of this kind. */
function candidateColumns(value: unknown, columns: readonly PushdownColumn[]): PushdownColumn[] {
  const has = (...wanted: PushdownColumn[]) => wanted.filter(column => columns.includes(column))
  if (value === null || value === undefined) return columns.filter(column => column !== "t")
  if (typeof value === "string") return has("t", "tn")
  if (typeof value === "boolean") return has("b")
  if (typeof value === "bigint") return has("bi")
  if (value instanceof Date) return has("ts", "ts2")
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return has("dbl", "dec")
    return Number.isSafeInteger(value) && !Object.is(value, -0) ? has("i", "bi", "dbl", "dec") : has("dbl", "dec")
  }
  return []
}

export interface PushdownSummary {
  /** Predicate executions compared with the oracle. */
  checked: number
  /** Every cell written (or attempted), and whether the dialect could store it. */
  attempted: { column: PushdownColumn; value: unknown; skipped: boolean; reason?: string }[]
  /** Cells the dialect cannot store, with the recorded reason (insert error or read-back difference). */
  skippedCells: { column: PushdownColumn; value: string; reason: string }[]
  /** Vectors with no storable cell at all. */
  skippedVectors: { id: string; reason: string }[]
  /** Predicates core's query validation refuses before any adapter sees them (non-finite or unsafe numbers, bigint literals). */
  validationRefused: number
  /** Compile-time refusals, by message. */
  refusals: Map<string, number>
}

/** Whether the predicate reads the wide decimal column. */
export const readsWideDecimal = (predicate: PredicateNode): boolean => {
  if (predicate.kind === "condition") return predicate.field === "decw"
  if (predicate.kind === "not") return readsWideDecimal(predicate.filter)
  if (predicate.kind === "and" || predicate.kind === "or") return predicate.filters.some(readsWideDecimal)
  return false
}

/** Whether the predicate compares anything with a text value containing U+0000. */
export const hasNulText = (predicate: PredicateNode): boolean => {
  if (predicate.kind === "condition") {
    const value = predicate.value
    const members = Array.isArray(value) ? value : value !== null && typeof value === "object" && !(value instanceof Date) ? [value.from, value.to] : [value]
    return members.some(member => typeof member === "string" && member.includes("\u0000"))
  }
  if (predicate.kind === "not") return hasNulText(predicate.filter)
  if (predicate.kind === "and" || predicate.kind === "or") return predicate.filters.some(hasNulText)
  return false
}

const TEXT_VALUES = ["", " ", "a", "A", "a ", "a  ", "a\t", "ab", "Ab", "é", "é", "É", "z", "ß", "ss", "İ", "i", "😀", "\u{10000}", "Ａ", "a%_\\", "%", "_", "\\", "a\u0000b", "2026-01-02", "10", "9"]
const DOUBLE_VALUES = [0, -0, 1, -1, 1.5, 2.5, 0.1, 0.2, 0.3, 0.30000000000000004, 1e15, 1e21, 1e-7, 9007199254740991, 9007199254740992, -9007199254740991, 123456789.12345, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]
const INTEGER_VALUES = [0, 1, -1, 2, 5, 10, 2147483647, -2147483648, 4294967296]
const BIGINT_VALUES = [0n, 1n, -1n, 9007199254740991n, 9007199254740992n, 9007199254740993n, -9007199254740993n, 4611686018427387904n, 9223372036854775807n, -9223372036854775808n]
const DECIMAL_VALUES = [0, 0.1, 0.2, 0.3, 0.1235, 1.5, 2.5, -2.5, 123456789.1234, 9999999999.9999]
const NUMBER_LITERALS = [0, -0, 1, -1, 1.5, 2.5, 0.1, 0.2, 0.3, 0.30000000000000004, 0.1235, 5, 10, 2147483647, 2147483648, -2147483649, 4294967296, 9007199254740991, 9007199254740992, -9007199254740992, 1e15, 4611686018427387904, 9223372036854775807, 1e19, 1e21, 1e-7, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]
const INSTANTS = [
  "1970-01-01T00:00:00.000Z", "1970-01-01T00:00:00.001Z", "1969-12-31T23:59:59.999Z", "1999-12-31T23:59:59.999Z", "2026-01-02T03:04:05.678Z", "2038-01-19T03:14:07.000Z", "2038-01-19T03:14:08.000Z",
  "0001-01-01T00:00:00.000Z", "0000-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z", "1000-01-01T00:00:00.000Z",
]
const TEMPORAL_LITERALS = [
  ...INSTANTS, "2026-01-02", "2026-01-02T03:04:05+00:00", "2026-01-02T08:34:05.678+05:30", "2026-01-02T03:04:05.678000Z", "2026-01-02T03:04:05.678001Z", "2026-01-02T03:04:05.6785Z", "2026-02-30",
  "not-a-date", "2026-01-02 03:04:05", "1", "", "10000-01-01T00:00:00Z", "-0001-01-01T00:00:00Z",
]
const COMPARISONS = ["eq", "neq", "gt", "gte", "lt", "lte"] as const

function adversarialDataset(): Cell[] {
  const cells: Cell[] = []
  for (const column of ["t", "tn"] as const) for (const value of TEXT_VALUES) cells.push({ column, value })
  for (const value of DOUBLE_VALUES) { cells.push({ column: "dbl", value }); cells.push({ column: "dec", value }) }
  for (const value of DECIMAL_VALUES) cells.push({ column: "dec", value })
  for (const value of INTEGER_VALUES) cells.push({ column: "i", value })
  for (const value of BIGINT_VALUES) cells.push({ column: "bi", value })
  for (const value of [true, false]) cells.push({ column: "b", value })
  for (const column of ["ts", "ts2"] as const) for (const value of INSTANTS) cells.push({ column, value: new Date(value) })
  return cells
}

function adversarialPredicates(columns: readonly PushdownColumn[]): PredicateNode[] {
  const out: PredicateNode[] = []
  const has = (column: PushdownColumn) => columns.includes(column)
  const compare = (column: PushdownColumn, literals: readonly unknown[]) => {
    for (const op of COMPARISONS) for (const literal of literals) out.push({ kind: "condition", field: column, op, value: literal as never })
    for (const literal of literals) out.push(Predicate.in(column, [literal as never, literals[0] as never, null]))
    for (const [from, to] of [[0, 1], [1, 0], [0.1, 0.3], [9007199254740991, 9007199254740993], [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY], [Number.NaN, 1]] as const) {
      if (typeof literals[0] === "number") out.push(Predicate.between(column, { from, to }), Predicate.between(column, { from }), Predicate.between(column, { to }))
    }
    out.push(Predicate.isNull(column), Predicate.isNotNull(column), Predicate.not(Predicate.gt(column, literals[1] as never)), Predicate.not(Predicate.in(column, literals.slice(0, 3) as never[])))
  }
  for (const column of ["t", "tn"] as const) {
    if (!has(column)) continue
    compare(column, [...TEXT_VALUES.slice(0, 20), "a\u0000b"])
    for (const needle of ["a", "A", "é", "a ", "%", "_", "\\", "", "ab", "😀", "\u{10000}", "a\u0000", "\u0000", "b"]) out.push(Predicate.contains(column, needle), Predicate.startsWith(column, needle), Predicate.endsWith(column, needle), Predicate.not(Predicate.contains(column, needle)))
    out.push(Predicate.isEmpty(column), Predicate.isNotEmpty(column), Predicate.not(Predicate.isEmpty(column)), Predicate.eq(column, 1), Predicate.gt(column, 1), Predicate.eq(column, true), Predicate.eq(column, new Date(0)), Predicate.in(column, ["a", 1]))
  }
  for (const column of ["i", "bi", "dbl", "dec"] as const) if (has(column)) compare(column, NUMBER_LITERALS)
  for (const column of ["i", "bi", "dbl", "dec"] as const) if (has(column)) out.push(Predicate.eq(column, "1"), Predicate.gt(column, "0"), Predicate.eq(column, true), Predicate.eq(column, new Date(0)), Predicate.contains(column, "1"), Predicate.isEmpty(column), Predicate.isNotEmpty(column), Predicate.isTrue(column))
  if (has("b")) for (const literal of [true, false, null, 1, "true"]) out.push(Predicate.eq("b", literal as never), Predicate.neq("b", literal as never), Predicate.isTrue("b"), Predicate.isFalse("b"), Predicate.not(Predicate.isTrue("b")), Predicate.gt("b", literal as never), Predicate.in("b", [literal as never]))
  for (const column of ["ts", "ts2"] as const) {
    if (!has(column)) continue
    compare(column, [...TEMPORAL_LITERALS, ...INSTANTS.map(value => new Date(value))])
    out.push(Predicate.eq(column, 0), Predicate.gt(column, true), Predicate.contains(column, "2026"), Predicate.isEmpty(column), Predicate.between(column, { from: "2026-01-01", to: "2026-12-31" }))
  }
  return out
}

/** The generated corpus' predicates, renamed onto the dialect's columns (n onto a double or a decimal, s onto text), by iteration. */
function corpus(columns: readonly PushdownColumn[], iterations: number): PredicateNode[] {
  const numeric = (["dbl", "dec"] as const).filter(column => columns.includes(column))
  const next = predicateGenerator(PARITY_SEED)
  return Array.from({ length: iterations }, (_, index) => renameFields(next(), new Map([["n", numeric[index % numeric.length]!], ["s", index % 4 < 2 ? "t" : "tn"], ["b", "b"]])))
}

export interface PushdownScenarioHost {
  /** Registers one named test that proves `predicate.pushdownEquivalence`. */
  test(name: string, body: () => Promise<void>, timeoutMs: number): void
}

export function registerPredicatePushdownScenarios(host: PushdownScenarioHost, driver: PredicatePushdownDriver): void {
  const { repository, columns } = driver
  const summary: PushdownSummary = { checked: 0, attempted: [], skippedCells: [], skippedVectors: [], validationRefused: 0, refusals: new Map() }
  const rows: PushdownRow[] = []
  const cellRow = new Map<string, number | undefined>()
  let loaded: Promise<void> | undefined
  type Variant = { id: string; predicate: PredicateNode; expectation?: { cell: Cell; expected: string } }
  const variants: Variant[] = []

  const baseRow = (id: number): PushdownRow => ({ id, t: "", ...Object.fromEntries(columns.filter(column => column !== "t").map(column => [column, null])) })

  /** Writes one cell through the repository, reads it back, and keeps it only when it is stored faithfully. */
  async function storeCell(input: Cell): Promise<number | undefined> {
    // A whole number written to a bigint column is a bigint there.
    const cell: Cell = input.column === "bi" && typeof input.value === "number" ? { column: "bi", value: BigInt(input.value) } : input
    const key = `${cell.column}|${encodeKey(cell.value)}`
    if (cellRow.has(key)) return cellRow.get(key)
    const id = rows.length + summary.skippedCells.length + 1
    const attempt: PushdownSummary["attempted"][number] = { column: cell.column, value: cell.value, skipped: false }
    summary.attempted.push(attempt)
    const written = baseRow(id)
    written[cell.column] = cell.value
    const skip = (reason: string) => { attempt.skipped = true; attempt.reason = reason; summary.skippedCells.push({ column: cell.column, value: describe(cell.value), reason }); cellRow.set(key, undefined); return undefined }
    let encoded: Record<string, unknown>
    try {
      encoded = { ...written, ...(cell.value === null ? {} : { [cell.column]: driver.encode(cell.column, cell.value) }) }
    } catch (error) {
      return skip(`not representable by the driver: ${(error as Error).message}`)
    }
    try {
      await repository.insert(encoded as never)
    } catch (error) {
      return skip(`rejected on insert: ${String((error as Error).message).split("\n")[0]!.slice(0, 120)}`)
    }
    const read = await repository.findById(id)
    if (read === null) throw new Error(`row ${id} was inserted but not found`)
    const mismatch = columns.find(column => !same(column, written[column], (read as PushdownRow)[column] === undefined ? null : normalize(column, (read as PushdownRow)[column])))
    if (mismatch !== undefined) {
      await repository.delete(id)
      return skip(`stored as ${describe(normalize(mismatch, (read as PushdownRow)[mismatch]))}`)
    }
    const hydrated: PushdownRow = { id }
    for (const column of columns) hydrated[column] = normalize(column, (read as PushdownRow)[column])
    rows.push(hydrated)
    cellRow.set(key, id)
    return id
  }

  /** Entities hydrate DECIMAL as numbers; the driver returns strings. */
  function normalize(column: PushdownColumn, value: unknown): unknown {
    if (value === null || value === undefined) return null
    if ((column === "dec" || column === "decw") && typeof value === "string") return Number(value)
    return value
  }

  async function loadAll(): Promise<void> {
    await driver.clear()
    await storeCell({ column: "t", value: "" })
    // Vectors.
    const suite = loadConformanceVectors(join(fileURLToPath(import.meta.url), "../../vectors")).find(candidate => candidate.suiteId === "predicate-semantics")
    if (suite === undefined) throw new Error("the predicate-semantics vector suite is missing")
    for (const vector of suite.vectors) {
      const input = vector.input as { record: Record<string, unknown>; predicate: PredicateNode }
      const record = decode(input.record) as Record<string, unknown>
      const predicate = decode(input.predicate) as PredicateNode
      const fields = [...fieldsOf(predicate)]
      const perField = fields.map(field => candidateColumns(Object.hasOwn(record, field) ? record[field] : null, columns))
      const count = Math.max(1, ...perField.map(candidates => candidates.length))
      let stored = 0
      for (let variant = 0; variant < count; variant++) {
        const mapping = new Map<string, string>()
        const cells: Cell[] = []
        fields.forEach((field, index) => {
          const candidates = perField[index]!
          if (candidates.length === 0) return
          const column = candidates[variant % candidates.length]!
          mapping.set(field, column)
          cells.push({ column, value: Object.hasOwn(record, field) ? record[field] : null })
        })
        if (cells.length !== fields.length) continue
        let all = true
        for (const cell of cells) if (cell.value !== null && (await storeCell(cell)) === undefined) all = false
        if (!all) continue
        stored++
        const single = fields.length === 1 && Object.hasOwn(record, fields[0]!) && record[fields[0]!] !== null && !(cells[0]!.column === "bi" && typeof record[fields[0]!] !== "bigint")
        variants.push({ id: `${vector.id}@${[...mapping.values()].join(",")}`, predicate: renameFields(predicate, mapping), ...(single ? { expectation: { cell: cells[0]!, expected: String(vector.expected) } } : {}) })
      }
      if (stored === 0) summary.skippedVectors.push({ id: vector.id, reason: `no column of this dialect stores ${describe(Object.values(record)[0])}` })
    }
    for (const cell of adversarialDataset()) await storeCell(cell)
    for (const row of parityDataset()) {
      await storeCell({ column: "dbl", value: row.n }); await storeCell({ column: "dec", value: row.n })
      await storeCell({ column: "tn", value: row.s }); if (row.s !== null) await storeCell({ column: "t", value: row.s })
      await storeCell({ column: "b", value: row.b })
    }
    // The table now holds exactly the accepted cells; read it all back once more through findMany and compare.
    const everything = await pageAll(undefined, false)
    expect(everything.map(row => row.id).sort((a, b) => a - b), "the table holds exactly the rows that were accepted").toEqual(rows.map(row => row.id).sort((a, b) => a - b))
  }

  const ensureLoaded = () => (loaded ??= loadAll())

  async function pageAll(predicate: PredicateNode | undefined, projected: boolean): Promise<PushdownRow[]> {
    const out: PushdownRow[] = []
    for (let page = 1; ; page++) {
      const result = await repository.findMany({ ...(predicate === undefined ? {} : { filter: predicate }), ...(projected ? { projection: { fields: ["id"] } } : {}), pagination: { kind: "offset", page, pageSize: 100 } })
      out.push(...result.rows)
      if (result.rows.length < 100) return out
    }
  }

  /** Whether core's query validation lets a caller's predicate through to an adapter. */
  function admissible(predicate: PredicateNode): boolean {
    try { validateQueryPlan({ filter: predicate }); return true } catch (error) {
      if (error instanceof ValidationError) return false
      throw error
    }
  }

  const ids = (found: readonly PushdownRow[]) => found.map(row => Number(row.id)).sort((a, b) => a - b)

  /** Runs one predicate through every read path; returns a description of the first disagreement, or undefined. */
  async function disagreement(label: string, predicate: PredicateNode): Promise<string | undefined> {
    const expected = rows.filter(row => evaluatePredicate(row as never, predicate)).map(row => row.id).sort((a, b) => a - b)
    // A caller's predicate must pass core's query validation to reach an adapter; one it refuses is not part of the contract.
    if (!admissible(predicate)) { summary.validationRefused++; return undefined }
    const detail = (what: string, actual: unknown) => `${label}: ${what}\n  predicate: ${show(predicate)}\n  oracle:    ${JSON.stringify(expected)}\n  adapter:   ${JSON.stringify(actual)}`
    try {
      const full = ids(await pageAll(predicate, false))
      if (JSON.stringify(full) !== JSON.stringify(expected)) return detail("findMany", full)
      const projected = ids(await pageAll(predicate, true))
      if (JSON.stringify(projected) !== JSON.stringify(expected)) return detail("findMany with a projection that omits the predicate fields", projected)
      // A single-row lookup by an always-true predicate is refused by design on MySQL (a destructive-looking all-row read).
      const one = await repository.findOneWhere!(predicate).catch((error: unknown) => {
        if (error instanceof ConfigurationError && /^All-row findOneWhere/.test(error.message)) return undefined
        throw error
      })
      if (one !== undefined && (one === null ? expected.length !== 0 : !expected.includes(Number(one.id)))) return detail("findOneWhere", one === null ? null : one.id)
      const bounded = await repository.countUpTo!(predicate, rows.length + 1)
      if (bounded !== expected.length) return detail("countUpTo", bounded)
      const small = await repository.countUpTo!(predicate, 3)
      if (small !== Math.min(expected.length, 3)) return detail("countUpTo(3)", small)
    } catch (error) {
      if (error instanceof ConfigurationError) {
        const operator = refusalKey(predicate)
        summary.refusals.set(`${operator} ${error.message}`, (summary.refusals.get(`${operator} ${error.message}`) ?? 0) + 1)
        if (!(driver.expectedRefusals ?? []).some(allowed => allowed.message.test(error.message) && allowed.when(predicate))) return detail(`was refused (${error.message}) but this dialect declares no such refusal`, "ConfigurationError")
        return undefined
      }
      return detail(`threw ${(error as Error).constructor.name}: ${String((error as Error).message).split("\n")[0]}`, "error")
    }
    summary.checked++
    return undefined
  }

  /** `<operator>:<column>:<literal kind>` of the leaves, to group disagreements when debugging. */
  function leafClass(predicate: PredicateNode): string {
    if (predicate.kind === "condition") return `${predicate.op}:${predicate.field}:${Array.isArray(predicate.value) ? "list" : predicate.value instanceof Date ? "date" : typeof predicate.value === "object" && predicate.value !== null ? "range" : typeof predicate.value === "number" ? (Number.isFinite(predicate.value) ? "num" : String(predicate.value)) : typeof predicate.value}`
    if (predicate.kind === "not") return `not(${leafClass(predicate.filter)})`
    if (predicate.kind === "and" || predicate.kind === "or") return `${predicate.kind}(${predicate.filters.map(leafClass).join(",")})`
    return "literal"
  }

  /** `<operator>:<column>` of the first condition, for matching declared refusals. */
  function refusalKey(predicate: PredicateNode): string {
    if (predicate.kind === "condition") return `${predicate.op}:${predicate.field}`
    if (predicate.kind === "not") return refusalKey(predicate.filter)
    if (predicate.kind === "and" || predicate.kind === "or") return predicate.filters.map(refusalKey).join("|")
    return "literal"
  }

  async function failures(items: readonly { label: string; predicate: PredicateNode }[]): Promise<string[]> {
    const found: string[] = []
    const debug = process.env.XONAVA_DEBUG_PUSHDOWN !== undefined
    const classes = new Map<string, { count: number; example: string }>()
    for (const item of items) {
      const problem = await disagreement(item.label, item.predicate)
      if (problem === undefined) continue
      found.push(problem)
      if (debug) {
        const simple = item.predicate.kind === "condition" || (item.predicate.kind === "not" && item.predicate.filter.kind === "condition")
        const klass = `${problem.split("\n")[0]!.replace(/^[^:]*: /, "").slice(0, 40)} | ${simple ? leafClass(item.predicate) : "composite"}`
        const entry = classes.get(klass) ?? { count: 0, example: problem }
        entry.count++
        classes.set(klass, entry)
      } else if (found.length >= 5) break
    }
    if (debug) for (const [klass, entry] of classes) console.log(`PUSHDOWN-CLASS x${entry.count} ${klass}\n${entry.example}`)
    return found.slice(0, 5)
  }

  host.test("returns exactly the rows the core oracle admits for every applicable predicate-semantics vector", async () => {
    await ensureLoaded()
    expect(variants.length, "most vectors are applicable on every dialect").toBeGreaterThanOrEqual(150)
    const problems = await failures(variants.map(variant => ({ label: variant.id, predicate: variant.predicate })))
    expect(problems, problems.join("\n")).toEqual([])
    // The vector's own declared truth: the row holding the record value is admitted exactly when the vector says true.
    for (const variant of variants) {
      if (variant.expectation === undefined || !admissible(variant.predicate)) continue
      const id = cellRow.get(`${variant.expectation.cell.column}|${encodeKey(variant.expectation.cell.value)}`)
      if (id === undefined) continue
      const admitted = ids(await pageAll(variant.predicate, true)).includes(id)
      expect(admitted, `${variant.id}: the vector declares ${variant.expectation.expected}`).toBe(variant.expectation.expected === "true")
    }
  }, 600_000)

  host.test("returns exactly the rows the core oracle admits for the seeded generated corpus of at least 1000 predicates", async () => {
    await ensureLoaded()
    const predicates = corpus(columns, PARITY_ITERATIONS)
    expect(predicates.length).toBeGreaterThanOrEqual(1000)
    const problems = await failures(predicates.map((predicate, index) => ({ label: `corpus#${index}`, predicate })))
    expect(problems, problems.join("\n")).toEqual([])
  }, 1_800_000)

  host.test("returns exactly the rows the core oracle admits for adversarial text, number, decimal, bigint and instant predicates", async () => {
    await ensureLoaded()
    const predicates = adversarialPredicates(columns)
    const problems = await failures(predicates.map((predicate, index) => ({ label: `adversarial#${index}`, predicate })))
    expect(problems, problems.join("\n")).toEqual([])
  }, 1_800_000)

  host.test("refuses, rather than answers, a number compared with a decimal column of more than 15 digits (it would have disagreed with the oracle)", async () => {
    await ensureLoaded()
    if (driver.rawExactDecimalCount === undefined) { expect(columns).not.toContain("decw"); return }
    // 18 significant digits: the entity hydrates the double 99999999999999.98, which is not the stored decimal.
    const id = 9_000_000
    await repository.insert({ id, t: "", decw: "99999999999999.9999" } as never)
    try {
      const stored = (await repository.findById(id))!
      const hydrated = Number(stored.decw)
      expect(Number.isFinite(hydrated)).toBe(true)
      const oracle = evaluatePredicate({ id, decw: hydrated }, Predicate.eq("decw", hydrated))
      expect(oracle, "the oracle sees equal doubles").toBe(true)
      expect(await driver.rawExactDecimalCount(hydrated), "an exact-decimal comparison would have returned nothing: the disagreement").toBe(0)
      for (const predicate of [Predicate.eq("decw", hydrated), Predicate.neq("decw", hydrated), Predicate.gt("decw", hydrated), Predicate.lte("decw", hydrated), Predicate.in("decw", [hydrated]), Predicate.between("decw", { from: hydrated }), Predicate.not(Predicate.eq("decw", hydrated))]) {
        const error = await repository.findMany({ filter: predicate }).then(() => undefined, (caught: unknown) => caught)
        expect(error, show(predicate)).toBeInstanceOf(ConfigurationError)
        summary.refusals.set(`${refusalKey(predicate)} ${(error as Error).message}`, 1)
        expect(driver.expectedRefusals?.some(allowed => allowed.message.test((error as Error).message) && allowed.when(predicate))).toBe(true)
        await expect(repository.countUpTo!(predicate, 5)).rejects.toBeInstanceOf(ConfigurationError)
        await expect(repository.findOneWhere!(predicate)).rejects.toBeInstanceOf(ConfigurationError)
      }
      // What is not a number comparison still works: the NULL test is answered by the database.
      expect(await repository.countUpTo!(Predicate.isNotNull("decw"), 5)).toBe(1)
    } finally {
      await repository.delete(id)
    }
  }, 60_000)

  host.test("states what it cannot store and what it refuses, and admits nothing from a refused or unstorable predicate", async () => {
    await ensureLoaded()
    if (process.env.XONAVA_DEBUG_PUSHDOWN) console.log(JSON.stringify({ checked: summary.checked, skippedCells: summary.skippedCells, skippedVectors: summary.skippedVectors, refusals: [...summary.refusals] }, null, 1))
    expect(summary.checked).toBeGreaterThan(2500)
    // What cannot be stored is a dialect fact, declared as rules and recorded with the reason: a cell is skipped exactly when a rule holds.
    const rules = driver.unstorable
    const wrong = summary.attempted.filter(attempt => attempt.skipped !== rules.some(rule => rule.column === attempt.column && rule.when(attempt.value)))
    expect(wrong.map(attempt => `${attempt.column}=${describe(attempt.value)} ${attempt.skipped ? `was skipped (${attempt.reason})` : "was stored"}`), "storability matches the declared rules").toEqual([])
    for (const rule of rules) expect(summary.attempted.some(attempt => attempt.column === rule.column && attempt.skipped && rule.when(attempt.value)), `the rule "${rule.column}: ${rule.why}" applies to some value`).toBe(true)
    expect(summary.skippedVectors.map(vector => vector.id).sort(), "the vectors this dialect cannot store").toEqual([...driver.unstorableVectors].sort())
    // A refusal happens only where declared, and every declared refusal happens.
    for (const allowed of driver.expectedRefusals ?? []) expect([...summary.refusals.keys()].some(message => allowed.message.test(message)), `refusal ${allowed.message} occurs`).toBe(true)
  }, 60_000)
}
