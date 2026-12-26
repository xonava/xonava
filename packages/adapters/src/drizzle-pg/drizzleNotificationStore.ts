import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { getTableConfig, type AnyPgTable } from "drizzle-orm/pg-core"
import type { NotificationStore } from "@xonava/core/notifications"
import { pgHoldTables } from "../drizzle-shared/holdGuard"
import { createSqlNotificationStore, type NotificationTables } from "../drizzle-shared/notificationStore"
import { pgRawDatabases } from "./pgSessions"
import type { PgDatabaseLike } from "./pgSession"
import { getAffectedRows } from "./pgUtils"
import { xonavaNotificationPreferences, xonavaNotifications } from "./schema/frameworkSchema"

const defaultTables: NotificationTables = { notifications: xonavaNotifications, notificationPreferences: xonavaNotificationPreferences }

/**
 * The PostgreSQL notification store. `notify` binds it to the operation's transaction, so a notification commits with the work it
 * tells about. Pass `tables` from `createPgFrameworkSchema` for another schema or other names.
 */
export function createDrizzlePgNotificationStore(database: PgDatabaseLike, tables: NotificationTables = defaultTables): NotificationStore {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = database as any
  const store = createSqlNotificationStore({
    db,
    tables,
    holds: pgHoldTables(getTableConfig(tables.notifications as AnyPgTable).schema),
    insertRows: 100,
    insertIgnore: (table, rows) => db.insert(table).values(rows).onConflictDoNothing(),
    upsert: (table, target, values, set) => db.insert(table).values(values).onConflictDoUpdate({ target, set }),
    affected: getAffectedRows,
  })
  return explainMissingDomain({ ...store, bind: (persistence) => createDrizzlePgNotificationStore(pgRawDatabases.resolve(persistence).db, tables) }, "postgres")
}
