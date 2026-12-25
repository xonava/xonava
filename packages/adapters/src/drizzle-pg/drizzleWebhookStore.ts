import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { sql, type SQL } from "drizzle-orm"
import { pgHoldTables } from "../drizzle-shared/holdGuard"
import { getTableConfig, type AnyPgTable } from "drizzle-orm/pg-core"
import type { WebhookStore } from "@xonava/core/webhooks"
import { createSqlWebhookStore, type WebhookTables } from "../drizzle-shared/webhookStore"
import { pgRawDatabases } from "./pgSessions"
import type { PgDatabaseLike } from "./pgSession"
import { getAffectedRows } from "./pgUtils"
import { xonavaWebhookDeliveries, xonavaWebhookEndpoints } from "./schema/frameworkSchema"

const defaultTables: WebhookTables = { webhookEndpoints: xonavaWebhookEndpoints, webhookDeliveries: xonavaWebhookDeliveries }

/**
 * The PostgreSQL webhook store. In a webhook management operation it binds to the operation's transaction, so the change
 * commits with its audit record. Pass `tables` from `createPgFrameworkSchema` for another schema or other names.
 */
export function createDrizzlePgWebhookStore(database: PgDatabaseLike, tables: WebhookTables = defaultTables): WebhookStore {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = database as any
  const store = createSqlWebhookStore({
    db,
    tables,
    holds: pgHoldTables(getTableConfig(tables.webhookDeliveries as AnyPgTable).schema),
    insertIgnore: (table, values) => db.insert(table).values(values).onConflictDoNothing(),
    affected: getAffectedRows,
    async increment(table, where: SQL) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const column = (table as any).consecutiveFailures
      const rows = (await db.update(table).set({ consecutiveFailures: sql`${column} + 1` }).where(where).returning({ value: column })) as { value: number }[]
      return rows.length === 0 ? null : Number(rows[0]!.value)
    },
    atomically: (statements) => db.transaction(async (tx: unknown) => { for (const statement of statements(tx)) await statement }),
  })
  return explainMissingDomain({ ...store, bind: (persistence) => createDrizzlePgWebhookStore(pgRawDatabases.resolve(persistence).db, tables) }, "postgres")
}
