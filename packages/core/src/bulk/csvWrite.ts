/** Characters a spreadsheet reads as the start of a formula. */
const FORMULA_START = /^'*[=+\-@\t\r]/
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/

const needsGuard = (value: string): boolean => FORMULA_START.test(value) && !PLAIN_NUMBER.test(value)

/** Puts a single quote before a value a spreadsheet would run. `unguardCsvFormula` removes exactly that quote. */
export function guardCsvFormula(value: string): string {
  return needsGuard(value) ? `'${value}` : value
}

export function unguardCsvFormula(value: string): string {
  return value.startsWith("'") && needsGuard(value.slice(1)) ? value.slice(1) : value
}

/** The text of a value in a CSV cell: empty for null and absent, ISO 8601 for dates, JSON for objects and lists. */
export function csvCellText(value: unknown, formulaGuard: boolean): string {
  if (value === null || value === undefined) return ""
  if (value instanceof Date) return value.toISOString()
  if (typeof value === "object") return JSON.stringify(value)
  if (typeof value !== "string") return String(value as number | boolean | bigint)
  return formulaGuard ? guardCsvFormula(value) : value
}

export function csvLine(cells: readonly string[], delimiter = ","): string {
  const quoted = cells.map((cell) => (cell.includes(delimiter) || /["\r\n]|^\uFEFF/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell))
  // One empty cell would otherwise be a blank line, which some readers drop.
  return `${quoted.length === 1 && quoted[0] === "" ? '""' : quoted.join(delimiter)}\r\n`
}
