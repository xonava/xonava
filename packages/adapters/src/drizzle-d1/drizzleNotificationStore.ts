import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import type { NotificationStore } from "@xonava/core/notifications"
import { D1_HOLD_TABLES } from "../drizzle-shared/holdGuard"
import { createSqlNotificationStore, type NotificationTables } from "../drizzle-shared/notificationStore"
import { getAffectedRows } from "./d1Utils"
import { xonavaNotificationPreferences, xonavaNotifications } from "./schema/frameworkSchema"

const defaultTables: NotificationTables = { notifications: xonavaNotifications, notificationPreferences: xonavaNotificationPreferences }

/**
 * The D1 notification store, over `drizzle(env.DB)`. D1 has no interactive transaction, so it does not bind: `notify` puts the
 * rows in the batch of the operation, for which `registerNotificationEntities` makes the table known to its provider.
 */
export function createDrizzleD1NotificationStore(database: object, tables: NotificationTables = defaultTables): NotificationStore {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = database as any
  return explainMissingDomain(createSqlNotificationStore({
    db,
    tables,
    holds: D1_HOLD_TABLES,
    // 15 columns a row, within D1's 100 bound values.
    insertRows: 6,
    insertIgnore: (table, rows) => db.insert(table).values(rows).onConflictDoNothing(),
    upsert: (table, target, values, set) => db.insert(table).values(values).onConflictDoUpdate({ target, set }),
    affected: getAffectedRows,
  }), "d1")
}
