import { is, SQL } from "drizzle-orm"
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core"
import { ValidationError } from "@xonava/core/domain"

/** D1 refuses a statement with more bound parameters than this. */
export const D1_MAX_BOUND_PARAMETERS = 100

const dialect = new SQLiteSyncDialect()

/**
 * Refuses, before D1 sees it, a statement that would bind more than D1 allows. `parts` are the statement's SQL fragments and the
 * number of parameters it binds besides them (limit, offset, set values). Nothing is truncated and no value is reported.
 */
export function assertD1ParameterLimit(operation: string, ...parts: ReadonlyArray<unknown>): void {
  let count = 0
  for (const part of parts) {
    if (typeof part === "number") count += part
    else if (is(part, SQL)) count += dialect.sqlToQuery(part).params.length
  }
  if (count > D1_MAX_BOUND_PARAMETERS) {
    throw new ValidationError(`${operation} needs ${count} bound parameters and D1 allows ${D1_MAX_BOUND_PARAMETERS} in one statement. Fix: filter by fewer values or conditions (a list of more than 10 values in one "in" condition counts as one).`)
  }
}

/** The values an UPDATE binds: a SQL expression (a version increment) and an omitted field bind none of their own. */
export function d1SetParameterCount(data: Record<string, unknown>): number {
  return Object.values(data).filter((value) => value !== undefined && !is(value, SQL)).length
}
