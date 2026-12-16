import type { SchemaState } from "@xonava/core/admin"

export interface SchemaClassification {
  readonly state: SchemaState
  /** The shipped ids that are not recorded, in shipping order. */
  readonly pending: readonly string[]
  /** Recorded ids this build does not ship. */
  readonly unknown: readonly string[]
  /** Whether an apply may run: only from `uninitialised`, `pending` or `current` (where it is a no-op). */
  readonly canApply: boolean
  readonly reason?: "SCHEMA_AHEAD" | "SCHEMA_UNVERSIONED" | "SCHEMA_INCONSISTENT"
  readonly explanation?: string
}

export interface ClassifyInput {
  /** The migration ids this build ships, in order. */
  readonly shipped: readonly string[]
  /** The ids the schema version table records, or null when that table does not exist. */
  readonly recorded: readonly string[] | null
  /** Whether the first reference migration's tables exist (the database holds framework tables of some version). */
  readonly hasFrameworkTables: boolean
  /** The id of the migration that creates the schema version table. */
  readonly versionMigration: string
  /** Whether every shipped file can be applied again over a database that already ran some (PostgreSQL: all are idempotent). */
  readonly rerunnable?: boolean
}

/**
 * Decides how a database stands against the shipped migrations. This is the only place that turns "recorded" ids into a state, so
 * `status`, `apply` and `doctor` agree. It fails closed: anything it cannot prove (newer schema, out-of-order records, framework
 * tables nobody recorded) forbids an apply.
 */
export function classifySchema(input: ClassifyInput): SchemaClassification {
  const { shipped, recorded } = input
  if (recorded === null || (recorded.length === 0 && input.hasFrameworkTables)) {
    if (input.hasFrameworkTables && input.rerunnable === true) {
      return { state: "unversioned", pending: shipped, unknown: [], canApply: true, explanation: "framework tables exist but no schema version records them; every shipped file is idempotent on this database, so apply runs them all again" }
    }
    if (input.hasFrameworkTables) {
      return { state: "unversioned", pending: shipped, unknown: [], canApply: false, reason: "SCHEMA_UNVERSIONED", explanation: `framework tables exist but no schema version records which migrations ran; apply the shipped migrations by hand up to ${input.versionMigration} (it records the earlier ones), then run this command again` }
    }
    return { state: "uninitialised", pending: shipped, unknown: [], canApply: true }
  }
  const known = new Set(shipped)
  const unknown = recorded.filter((id) => !known.has(id))
  const have = new Set(recorded)
  const pending = shipped.filter((id) => !have.has(id))
  if (unknown.length > 0) {
    return { state: "ahead", pending, unknown, canApply: false, reason: "SCHEMA_AHEAD", explanation: `the database records migrations this version does not ship (${unknown.join(", ")}): it holds a newer framework schema; upgrade @xonava/adapters, never apply older migrations over it` }
  }
  const firstMissing = shipped.findIndex((id) => !have.has(id))
  if (firstMissing !== -1 && shipped.slice(firstMissing + 1).some((id) => have.has(id))) {
    return { state: "inconsistent", pending, unknown, canApply: false, reason: "SCHEMA_INCONSISTENT", explanation: `${shipped[firstMissing]} is not recorded although a later migration is; the migrations were not applied in order, so the CLI will not guess: repair the records or the schema by hand` }
  }
  return { state: pending.length === 0 ? "current" : "pending", pending, unknown, canApply: true }
}
