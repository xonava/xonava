/**
 * Bulk seeding for the scale suite. A table is filled by one `INSERT ... SELECT` over a generated series, so a hundred thousand
 * rows take a second, not minutes. The columns the table requires and a row does not name get a typed filler read from the
 * database catalog; the rows the scenarios depend on (status, times, keys) are named by the caller.
 */
export interface SeedDialect {
  /** Runs one statement (on one connection, for MySQL's recursion limit). */
  run(sql: string): Promise<void>
  /** The NOT NULL columns without a default or generation, with their declared type. */
  requiredColumns(table: string): Promise<ReadonlyArray<{ readonly name: string; readonly type: string }>>
  filler(type: string): string
  /** `FROM` source producing `n` rows with the row number in column `i`. */
  series(n: number): string
  /** A timestamp `secs` seconds from now (negative is the past), in the column representation of the dialect. */
  ts(secs: string): string
  /** The same instant as an ISO-8601 string with milliseconds, as the delivery records store it. */
  iso(secs: string): string
  cat(...parts: string[]): string
  /** `i` zero-padded to `width`. */
  pad(expr: string, width: number): string
  /** An expression of text (a JSON document built by `cat`) as the dialect's JSON column type. */
  json(expr: string): string
}

export type Overrides = Readonly<Record<string, string>>

/** `CASE` over the row bucket `i % modulo`: `[[upTo, value], ...]` with `rest` for the buckets above the last bound. */
export function bucket(i: string, modulo: number, cases: ReadonlyArray<readonly [number, string]>, rest: string): string {
  return `(CASE ${cases.map(([upTo, value]) => `WHEN (${i} % ${modulo}) < ${upTo} THEN ${value}`).join(" ")} ELSE ${rest} END)`
}

export async function seedTable(dialect: SeedDialect, table: string, rows: number, overrides: Overrides): Promise<void> {
  const required = await dialect.requiredColumns(table)
  const columns = [...new Set([...required.map((column) => column.name), ...Object.keys(overrides)])]
  const type = new Map(required.map((column) => [column.name, column.type]))
  const values = columns.map((name) => overrides[name] ?? dialect.filler(type.get(name) ?? ""))
  await dialect.run(`INSERT INTO ${table} (${columns.join(", ")}) SELECT ${values.join(", ")} ${dialect.series(rows)}`)
}
