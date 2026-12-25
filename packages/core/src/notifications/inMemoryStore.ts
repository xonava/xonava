import { NOTIFICATION_UNIQUE_FIELDS } from "./records"
import type { NotificationOwner, NotificationRecord, NotificationStore } from "./types"

/** The reference store, for tests of an application. It keeps everything in memory and joins no transaction: `bind` returns itself. */
export function createInMemoryNotificationStore(): NotificationStore {
  const records = new Map<string, NotificationRecord>()
  const choices = new Map<string, { readonly owner: NotificationOwner; readonly type: string; readonly channel: string; readonly enabled: boolean }>()
  const key = (...parts: readonly string[]): string => JSON.stringify(parts)
  const keyOf = (record: NotificationRecord): string => key(...NOTIFICATION_UNIQUE_FIELDS.map((field) => record[field]))
  const isMine = (owner: NotificationOwner, record: NotificationRecord | undefined): record is NotificationRecord =>
    record !== undefined && record.scopeId === owner.scopeId && record.recipientId === owner.recipientId && record.folder !== "none"
  const unreadOf = (owner: NotificationOwner): NotificationRecord[] => [...records.values()].filter((record) => isMine(owner, record) && record.folder === "inbox" && record.unread)
  const change = (record: NotificationRecord, patch: Partial<NotificationRecord>): void => { records.set(record.id, { ...record, ...patch }) }

  const store: NotificationStore = {
    bind: () => store,
    async insert(added) {
      const taken = new Set([...records.values()].map(keyOf))
      const ids: string[] = []
      for (const record of added) {
        if (taken.has(keyOf(record))) continue
        taken.add(keyOf(record))
        records.set(record.id, { ...record })
        ids.push(record.id)
      }
      return ids
    },
    async get(scopeId, id) {
      const record = records.get(id)
      return record?.scopeId === scopeId ? { ...record } : null
    },
    async list(owner, { folder, unreadOnly, before, limit }) {
      return [...records.values()]
        .filter((record) => isMine(owner, record) && record.folder === folder && (!unreadOnly || record.unread) && (before === undefined || record.id < before))
        .sort((left, right) => (left.id < right.id ? 1 : -1)).slice(0, limit).map((record) => ({ ...record }))
    },
    async countUnread(owner, limit) {
      return Math.min(unreadOf(owner).length, limit)
    },
    async markRead(owner, id, at) {
      const record = records.get(id)
      if (!isMine(owner, record)) return false
      if (record.unread) change(record, { unread: false, readAt: at })
      return true
    },
    async markReadUpTo(owner, upTo, at, limit) {
      const due = unreadOf(owner).filter((record) => record.id <= upTo).sort((left, right) => (left.id < right.id ? -1 : 1)).slice(0, limit)
      for (const record of due) change(record, { unread: false, readAt: at })
      return { marked: due.length, more: due.length === limit }
    },
    async archive(owner, id) {
      const record = records.get(id)
      if (!isMine(owner, record)) return false
      change(record, { folder: "archive" })
      return true
    },
    async preferences(owner) {
      return [...choices.values()].filter((choice) => choice.owner.scopeId === owner.scopeId && choice.owner.recipientId === owner.recipientId).map(({ type, channel, enabled }) => ({ type, channel, enabled }))
    },
    async preferencesOf(scopeId, type, channel, recipientIds) {
      const found = recipientIds.map((recipientId) => [recipientId, choices.get(key(scopeId, recipientId, type, channel))?.enabled] as const)
      return new Map(found.filter((entry): entry is readonly [string, boolean] => entry[1] !== undefined))
    },
    async setPreference(owner, { type, channel, enabled }) {
      choices.set(key(owner.scopeId, owner.recipientId, type, channel), { owner, type, channel, enabled })
    },
    async prune(now, limit) {
      const old = [...records.values()].filter((record) => record.expiresAt < now).slice(0, limit)
      for (const record of old) records.delete(record.id)
      return old.length
    },
  }
  return store
}
