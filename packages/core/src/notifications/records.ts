import { insertCommand, type AtomicBatchCommand } from "../persistence/atomicBatchCommands"
import type { EntityDescriptor } from "../persistence/provider"
import type { NotificationFolder, NotificationRecord } from "./types"

export type NotificationRow = Record<string, unknown>

export const notificationRow = (record: NotificationRecord): NotificationRow => ({ ...record, unread: record.unread ? 1 : 0 })

const nullable = (value: unknown): string | null => (value === null || value === undefined ? null : value as string)

export const notificationFromRow = (row: NotificationRow): NotificationRecord => ({
  id: row.id as string, scopeId: row.scopeId as string, tenantId: nullable(row.tenantId), recipientId: row.recipientId as string,
  type: row.type as string, payloadVersion: Number(row.payloadVersion), payload: row.payload as string,
  subjectType: nullable(row.subjectType), subjectId: nullable(row.subjectId), dedupeKey: row.dedupeKey as string,
  folder: row.folder as NotificationFolder, unread: Number(row.unread) === 1,
  createdAt: row.createdAt as string, readAt: nullable(row.readAt), expiresAt: row.expiresAt as string,
})

const text = { type: "string" } as const
const integer = { type: "integer" } as const
const optionalText = { type: "string", nullable: true } as const

export const NOTIFICATION_ENTITY: EntityDescriptor<NotificationRow> = {
  name: "xonavaNotification",
  primaryKey: "id",
  tenantField: "tenantId",
  fields: {
    id: text, scopeId: text, tenantId: optionalText, recipientId: text, type: text, payloadVersion: integer, payload: text,
    subjectType: optionalText, subjectId: optionalText, dedupeKey: text, folder: text, unread: integer, createdAt: text, readAt: optionalText, expiresAt: text,
  },
}

/** Two notifications with the same values of these are one. A batch insert of the second changes nothing and does not fail. */
export const NOTIFICATION_UNIQUE_FIELDS = Object.freeze(["scopeId", "recipientId", "type", "dedupeKey"] as const)

export const insertNotificationCommand = (record: NotificationRecord): AtomicBatchCommand => insertCommand({ entity: NOTIFICATION_ENTITY, values: notificationRow(record) })
