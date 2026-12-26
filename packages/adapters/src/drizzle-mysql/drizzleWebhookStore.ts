import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { sql, type SQL } from "drizzle-orm"
import { mysqlHoldTables } from "../drizzle-shared/holdGuard"
import { getTableConfig, type AnyMySqlTable } from "drizzle-orm/mysql-core"
import type { WebhookStore } from "@xonava/core/webhooks"
import { createSqlWebhookStore, type WebhookTables } from "../drizzle-shared/webhookStore"
import { mySqlSessions } from "./mysqlSessions"
import type { MySqlDatabaseLike } from "./drizzleRepository"
import { xonavaWebhookDeliveries, xonavaWebhookEndpoints } from "./schema/frameworkSchema"

const defaultTables: WebhookTables = { webhookEndpoints: xonavaWebhookEndpoints, webhookDeliveries: xonavaWebhookDeliveries }

const affected = (result: unknown): number => Number((Array.isArray(result) ? (result[0] as { affectedRows?: number }) : (result as { affectedRows?: number }))?.affectedRows ?? 0)

/** The MySQL webhook store; see `createDrizzlePgWebhookStore` for the binding. */
export function createDrizzleMySqlWebhookStore(database: MySqlDatabaseLike, tables: WebhookTables = defaultTables): WebhookStore {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = database as any
  const store = createSqlWebhookStore({
    db,
    tables,
    holds: mysqlHoldTables(getTableConfig(tables.webhookDeliveries as AnyMySqlTable).schema),
    // Only a duplicate key is ignored (unlike INSERT IGNORE, which also truncates over-long values).
    insertIgnore: (table, values) => db.insert(table).values(values).onDuplicateKeyUpdate({ set: { id: sql`id` } }),
    affected,
    async increment(table, where: SQL) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const column = (table as any).consecutiveFailures
      // MySQL has no RETURNING: the update locks the row until the read in the same transaction.
      return db.transaction(async (tx: typeof db) => {
        if (affected(await tx.update(table).set({ consecutiveFailures: sql`${column} + 1` }).where(where)) === 0) return null
        const rows = (await tx.select({ value: column }).from(table).where(where).limit(1)) as { value: number }[]
        return Number(rows[0]!.value)
      })
    },
    atomically: (statements) => db.transaction(async (tx: unknown) => { for (const statement of statements(tx)) await statement }),
  })
  return explainMissingDomain({ ...store, bind: (persistence) => createDrizzleMySqlWebhookStore(mySqlSessions.resolve(persistence), tables) }, "mysql")
}
