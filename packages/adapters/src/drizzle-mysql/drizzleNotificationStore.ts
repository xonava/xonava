import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { sql } from "drizzle-orm"
import { getTableConfig, type AnyMySqlTable } from "drizzle-orm/mysql-core"
import type { NotificationStore } from "@xonava/core/notifications"
import { mysqlHoldTables } from "../drizzle-shared/holdGuard"
import { createSqlNotificationStore, type NotificationTables } from "../drizzle-shared/notificationStore"
import type { MySqlDatabaseLike } from "./drizzleRepository"
import { mySqlSessions } from "./mysqlSessions"
import { getMySqlAffectedRows } from "./mysqlUtils"
import { xonavaNotificationPreferences, xonavaNotifications } from "./schema/frameworkSchema"

const defaultTables: NotificationTables = { notifications: xonavaNotifications, notificationPreferences: xonavaNotificationPreferences }

/** The MySQL notification store; see `createDrizzlePgNotificationStore` for the binding. */
export function createDrizzleMySqlNotificationStore(database: MySqlDatabaseLike, tables: NotificationTables = defaultTables): NotificationStore {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = database as any
  const store = createSqlNotificationStore({
    db,
    tables,
    holds: mysqlHoldTables(getTableConfig(tables.notifications as AnyMySqlTable).schema),
    insertRows: 100,
    // Only a duplicate key is ignored (unlike INSERT IGNORE, which also truncates over-long values).
    insertIgnore: (table, rows) => db.insert(table).values(rows).onDuplicateKeyUpdate({ set: { id: sql`id` } }),
    upsert: (table, _key, values, set) => db.insert(table).values(values).onDuplicateKeyUpdate({ set }),
    affected: getMySqlAffectedRows,
  })
  return explainMissingDomain({ ...store, bind: (persistence) => createDrizzleMySqlNotificationStore(mySqlSessions.resolve(persistence), tables) }, "mysql")
}
