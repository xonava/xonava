import { sql } from "drizzle-orm"
import { getTableConfig, type AnyMySqlTable } from "drizzle-orm/mysql-core"
import type { LegalHoldStore } from "@xonava/core/governance"
import { createDrizzleLegalHoldStore, type HoldSession } from "../drizzle-shared/legalHoldStore"
import { mysqlHoldTables } from "../drizzle-shared/holdGuard"
import { getMySqlAffectedRows, isMySqlDeadlock } from "./mysqlUtils"

/** Waits for every delete that is running: each shares the gate row until it commits. */
export async function lockMySqlHoldPlacement(tx: { execute?(statement: unknown): PromiseLike<unknown> }, table: AnyMySqlTable): Promise<void> {
  const found = await tx.execute!(sql.raw(`SELECT id FROM ${mysqlHoldTables(getTableConfig(table).schema).gate} WHERE id = 1 FOR UPDATE`)) as unknown as [unknown[]]
  if (found[0].length !== 1) throw new Error("The governance_gate row is missing. Fix: apply migration 0023_data_governance.")
}

/** Legal holds on MySQL. `table` is the framework `governanceHolds` table; `governance_gate` sits next to it. */
export function createDrizzleMySqlLegalHoldStore(db: unknown, table: AnyMySqlTable): LegalHoldStore {
  const database = db as { transaction<T>(work: (tx: HoldSession) => Promise<T>): Promise<T> }
  return createDrizzleLegalHoldStore(db, table, {
    async exclusive(work) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await database.transaction(async (tx) => {
            await lockMySqlHoldPlacement(tx, table)
            await work(tx)
          })
        } catch (error) {
          if (!isMySqlDeadlock(error) || attempt >= 5) throw error
        }
      }
    },
    shared: <T>(work: (tx: HoldSession) => Promise<T>) => database.transaction(async (tx) => {
      await tx.execute!(sql.raw(`SELECT id FROM ${mysqlHoldTables(getTableConfig(table).schema).gate} WHERE id = 1 FOR SHARE`))
      return work(tx)
    }),
    affectedRows: getMySqlAffectedRows,
  })
}
