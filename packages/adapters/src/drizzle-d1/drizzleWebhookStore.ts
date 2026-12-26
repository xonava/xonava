import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { sql, type SQL } from "drizzle-orm"
import { D1_HOLD_TABLES } from "../drizzle-shared/holdGuard"
import type { WebhookStore } from "@xonava/core/webhooks"
import { createSqlWebhookStore, type WebhookTables } from "../drizzle-shared/webhookStore"
import { getAffectedRows } from "./d1Utils"
import { xonavaWebhookDeliveries, xonavaWebhookEndpoints } from "./schema/frameworkSchema"

const defaultTables: WebhookTables = { webhookEndpoints: xonavaWebhookEndpoints, webhookDeliveries: xonavaWebhookDeliveries }

/**
 * The D1 webhook store, over `drizzle(env.DB)`. D1 has no interactive transaction, so it does not bind: a management change
 * is written while the operation's batch is prepared, and the audit record follows in the batch.
 */
export function createDrizzleD1WebhookStore(database: object, tables: WebhookTables = defaultTables): WebhookStore {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = database as any
  return explainMissingDomain(createSqlWebhookStore({
    db,
    tables,
    holds: D1_HOLD_TABLES,
    insertIgnore: (table, values) => db.insert(table).values(values).onConflictDoNothing(),
    affected: getAffectedRows,
    async increment(table, where: SQL) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const column = (table as any).consecutiveFailures
      const rows = (await db.update(table).set({ consecutiveFailures: sql`${column} + 1` }).where(where).returning({ value: column })) as { value: number }[]
      return rows.length === 0 ? null : Number(rows[0]!.value)
    },
    atomically: async (statements) => { await db.batch(statements(db)) },
  }), "d1")
}
