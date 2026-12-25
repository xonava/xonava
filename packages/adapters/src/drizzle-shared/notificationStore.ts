import { and, asc, desc, eq, getTableColumns, inArray, lt, lte, sql, type AnyColumn, type SQL, type Table } from "drizzle-orm"
import { NOTIFICATION_ENTITY, notificationFromRow, notificationRow, type NotificationOwner, type NotificationStore } from "@xonava/core/notifications"
import { tenantNotHeld, type HoldTables } from "./holdGuard"
import type { DrizzleEntityRegistryLike } from "./defineDrizzleEntity.js"

/** The notification tables, with the columns they have in every dialect. */
export interface NotificationTables {
  readonly notifications: object
  readonly notificationPreferences: object
}

type Row = Record<string, unknown>
type Columns = Record<string, AnyColumn>

/**
 * Registers the notification table on the registry of the application's persistence provider. D1 needs it: there a notification
 * is written by the batch of the operation that sends it.
 */
export function registerNotificationEntities<TTable extends Table>(registry: DrizzleEntityRegistryLike<TTable>, tables: { readonly notifications: TTable }): void {
  registry.register(NOTIFICATION_ENTITY, tables.notifications, getTableColumns(tables.notifications) as Record<string, AnyColumn>)
}

/** What differs between the dialects. `db` is the Drizzle database or transaction. */
export interface NotificationStoreDriver {
  /** The part of the Drizzle query builder every dialect shares. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly db: any
  readonly tables: NotificationTables
  /** Rows of one insert statement, within the database's limit on bound values. */
  readonly insertRows: number
  insertIgnore(table: object, rows: readonly Row[]): Promise<unknown>
  upsert(table: object, key: readonly AnyColumn[], values: Row, set: Row): Promise<unknown>
  affected(result: unknown): number
  /** Where legal holds are read, next to the notification table. */
  readonly holds: HoldTables
}

/** At most this many ids per statement, within D1's 100 bound values. */
const IDS = 90

const chunks = <T>(values: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(values.length / size) }, (_, index) => values.slice(index * size, (index + 1) * size))

export function createSqlNotificationStore(driver: NotificationStoreDriver): NotificationStore {
  const { db } = driver
  const table = driver.tables.notifications
  const choices = driver.tables.notificationPreferences
  const n = table as unknown as Columns
  const p = choices as unknown as Columns
  /** The scope and the recipient, in every statement of an owner. */
  const own = (owner: NotificationOwner): SQL => and(eq(n.scopeId!, owner.scopeId), eq(n.recipientId!, owner.recipientId))!
  const one = (owner: NotificationOwner, id: string): SQL => and(eq(n.id!, id), own(owner), inArray(n.folder!, ["inbox", "archive"]))!
  const unread = (owner: NotificationOwner): SQL => and(own(owner), eq(n.folder!, "inbox"), eq(n.unread!, 1))!
  const exists = async (where: SQL): Promise<boolean> => ((await db.select({ id: n.id! }).from(table).where(where).limit(1)) as Row[]).length > 0

  return {
    async insert(records) {
      const stored: string[] = []
      for (const part of chunks(records, driver.insertRows)) await driver.insertIgnore(table, part.map(notificationRow))
      // An id is new for each call, so a row that has it was stored by this one.
      for (const part of chunks(records, IDS)) stored.push(...((await db.select({ id: n.id! }).from(table).where(inArray(n.id!, part.map((record) => record.id)))) as Row[]).map((row) => row.id as string))
      return stored
    },
    async get(scopeId, id) {
      const row = ((await db.select().from(table).where(and(eq(n.id!, id), eq(n.scopeId!, scopeId))).limit(1)) as Row[])[0]
      return row === undefined ? null : notificationFromRow(row)
    },
    async list(owner, { folder, unreadOnly, before, limit }) {
      const where = and(own(owner), eq(n.folder!, folder), unreadOnly ? eq(n.unread!, 1) : undefined, before === undefined ? undefined : lt(n.id!, before))
      return ((await db.select().from(table).where(where).orderBy(desc(n.id!)).limit(limit)) as Row[]).map(notificationFromRow)
    },
    async countUnread(owner, limit) {
      return ((await db.select({ id: n.id! }).from(table).where(unread(owner)).limit(limit)) as Row[]).length
    },
    async markRead(owner, id, at) {
      if (driver.affected(await db.update(table).set({ unread: 0, readAt: at }).where(and(one(owner, id), eq(n.unread!, 1)))) > 0) return true
      return exists(one(owner, id))
    },
    async markReadUpTo(owner, upTo, at, limit) {
      const due = and(unread(owner), lte(n.id!, upTo))!
      const last = ((await db.select({ id: n.id! }).from(table).where(due).orderBy(asc(n.id!)).limit(1).offset(limit - 1)) as Row[])[0]
      const marked = driver.affected(await db.update(table).set({ unread: 0, readAt: at }).where(last === undefined ? due : and(unread(owner), lte(n.id!, last.id))))
      return { marked, more: last !== undefined }
    },
    async archive(owner, id) {
      if (driver.affected(await db.update(table).set({ folder: "archive" }).where(and(eq(n.id!, id), own(owner), eq(n.folder!, "inbox")))) > 0) return true
      return exists(one(owner, id))
    },
    async preferences(owner) {
      const rows = (await db.select().from(choices).where(and(eq(p.scopeId!, owner.scopeId), eq(p.recipientId!, owner.recipientId)))) as Row[]
      return rows.map((row) => ({ type: row.type as string, channel: row.channel as string, enabled: Number(row.enabled) === 1 }))
    },
    async preferencesOf(scopeId, type, channel, recipientIds) {
      const found = new Map<string, boolean>()
      for (const part of chunks(recipientIds, IDS)) {
        const rows = (await db.select({ recipientId: p.recipientId!, enabled: p.enabled! }).from(choices).where(and(eq(p.scopeId!, scopeId), inArray(p.recipientId!, part), eq(p.type!, type), eq(p.channel!, channel)))) as Row[]
        for (const row of rows) found.set(row.recipientId as string, Number(row.enabled) === 1)
      }
      return found
    },
    async setPreference(owner, { type, channel, enabled }, at) {
      const set = { enabled: enabled ? 1 : 0, updatedAt: at }
      await driver.upsert(choices, [p.scopeId!, p.recipientId!, p.type!, p.channel!], { ...owner, type, channel, ...set }, set)
    },
    async prune(now, limit) {
      const expired = lt(n.expiresAt!, now)
      let deleted = 0
      while (deleted < limit) {
        const ids = ((await db.select({ id: n.id! }).from(table).where(and(expired, tenantNotHeld(driver.holds, n.tenantId, false))).limit(Math.min(IDS, limit - deleted))) as Row[]).map((row) => row.id as string)
        if (ids.length === 0) break
        const count = driver.affected(await db.delete(table).where(and(inArray(n.id!, ids), tenantNotHeld(driver.holds, n.tenantId))))
        deleted += count
        if (count === 0) break
      }
      return deleted
    },
  }
}
