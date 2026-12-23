import { sql } from "drizzle-orm"
import { getTableConfig, type AnyPgTable } from "drizzle-orm/pg-core"
import type { LegalHoldStore } from "@xonava/core/governance"
import { createDrizzleLegalHoldStore, type HoldSession } from "../drizzle-shared/legalHoldStore"
import { pgHoldTables } from "../drizzle-shared/holdGuard"
import { getAffectedRows } from "./pgUtils"

/** Legal holds on PostgreSQL. `table` is the framework `governanceHolds` table. `db` must be a database, not a transaction. */
export function createDrizzlePgLegalHoldStore(db: unknown, table: AnyPgTable): LegalHoldStore {
  const database = db as { transaction<T>(work: (tx: HoldSession) => Promise<T>): Promise<T> }
  const lock = sql.raw(`LOCK TABLE ${pgHoldTables(getTableConfig(table).schema).holds} IN ACCESS EXCLUSIVE MODE`)
  return createDrizzleLegalHoldStore(db, table, {
    // Every delete reads this table and so shares it until it commits: the lock waits for them.
    exclusive: (work) => database.transaction(async (tx) => { await tx.execute!(lock); await work(tx) }),
    // Reading the holds takes ACCESS SHARE until commit, which a placement's ACCESS EXCLUSIVE lock waits for.
    shared: <T>(work: (tx: HoldSession) => Promise<T>) => database.transaction(async (tx) => work(tx)) as Promise<T>,
    affectedRows: getAffectedRows,
  })
}
