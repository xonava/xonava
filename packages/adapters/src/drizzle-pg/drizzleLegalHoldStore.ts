import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { sql } from "drizzle-orm"
import { getTableConfig, type AnyPgTable } from "drizzle-orm/pg-core"
import type { LegalHoldStore } from "@xonava/core/governance"
import { createDrizzleLegalHoldStore, type HoldSession } from "../drizzle-shared/legalHoldStore"
import { pgHoldTables } from "../drizzle-shared/holdGuard"
import { getAffectedRows } from "./pgUtils"

/** Waits for every delete that is running: each reads the holds table and so shares it until it commits. */
export async function lockPgHoldPlacement(tx: { execute?(statement: unknown): PromiseLike<unknown> }, table: AnyPgTable): Promise<void> {
  const tables = pgHoldTables(getTableConfig(table).schema)
  await tx.execute!(sql.raw(`LOCK TABLE ${tables.holds} IN ACCESS EXCLUSIVE MODE`))
  // A new version of the gate row, so a delete on an older snapshot cannot lock it and fails.
  // RETURNING, because drivers differ in how they report the row count of a raw statement.
  const moved = await tx.execute!(sql.raw(`UPDATE ${tables.snapshotGate} SET id = 1 WHERE id = 1 RETURNING id`)) as { rows?: unknown[] } | unknown[]
  const rows = Array.isArray(moved) ? moved : moved.rows
  if (rows?.length !== 1) throw new Error("The governance_gate row is missing. Fix: insert its one row again as the baseline of the domain legal-holds does (migrations directory of @xonava/adapters).")
}

/** Legal holds on PostgreSQL. `table` is the framework `governanceHolds` table. `db` must be a database, not a transaction. */
export function createDrizzlePgLegalHoldStore(db: unknown, table: AnyPgTable): LegalHoldStore {
  const database = db as { transaction<T>(work: (tx: HoldSession) => Promise<T>): Promise<T> }
  return explainMissingDomain(createDrizzleLegalHoldStore(db, table, {
    exclusive: (work) => database.transaction(async (tx) => { await lockPgHoldPlacement(tx, table); await work(tx) }),
    // Reading the holds takes ACCESS SHARE until commit, which a placement's ACCESS EXCLUSIVE lock waits for.
    shared: <T>(work: (tx: HoldSession) => Promise<T>) => database.transaction(async (tx) => work(tx)) as Promise<T>,
    affectedRows: getAffectedRows,
  }), "postgres")
}
