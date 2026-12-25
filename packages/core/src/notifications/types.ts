import type { IoContext } from "../operation/deadline"
import type { IoSpec } from "../operation/ioGuard"
import type { PersistenceProvider } from "../persistence/provider"

/** Where a notification is: in the inbox, archived, or in no list because the recipient switched the inbox off for its type. */
export type NotificationFolder = "inbox" | "archive" | "none"

/** One recipient of one scope. Taken from the request, never from input. */
export interface NotificationOwner {
  readonly scopeId: string
  /** Set for a tenant scope: legal holds, erasure and tenant-scoped persistence go by it. */
  readonly tenantId: string | null
  readonly recipientId: string
}

export interface NotificationRecord extends NotificationOwner {
  /** Sorts by creation time. */
  readonly id: string
  readonly type: string
  readonly payloadVersion: number
  /** JSON text of the payload. */
  readonly payload: string
  readonly subjectType: string | null
  readonly subjectId: string | null
  readonly dedupeKey: string
  readonly folder: NotificationFolder
  readonly unread: boolean
  readonly createdAt: string
  readonly readAt: string | null
  /** When the retention prune may delete it. */
  readonly expiresAt: string
}

export interface NotificationPreference {
  readonly type: string
  readonly channel: string
  readonly enabled: boolean
}

export interface ListNotificationsQuery {
  readonly folder: "inbox" | "archive"
  readonly unreadOnly: boolean
  /** Return ids before this one: the list is newest first. */
  readonly before?: string
  readonly limit: number
}

/**
 * Persistence of notifications. Every statement of an owner names the scope and the recipient, so a record of somebody else is
 * not found. Only `prune` crosses scopes. `@xonava/testing` has the contract every store passes.
 */
export interface NotificationStore {
  /**
   * Binds the store to an operation's persistence, so its writes join that transaction. A store without it (D1) is written
   * through the operation's batch, for which the application's persistence provider has the tables registered.
   */
  bind?(persistence: PersistenceProvider): NotificationStore
  /** Inserts each record unless its scope, recipient, type and deduplication key are taken. Returns the ids it stored. */
  insert(records: readonly NotificationRecord[], io?: IoContext): Promise<readonly string[]>
  get(scopeId: string, id: string, io?: IoContext): Promise<NotificationRecord | null>
  /** Newest first. */
  list(owner: NotificationOwner, query: ListNotificationsQuery, io?: IoContext): Promise<readonly NotificationRecord[]>
  /** Unread notifications in the inbox, counted up to `limit`. */
  countUnread(owner: NotificationOwner, limit: number, io?: IoContext): Promise<number>
  /** False when the owner has no such notification. Marking a read one again changes nothing. */
  markRead(owner: NotificationOwner, id: string, at: string, io?: IoContext): Promise<boolean>
  /**
   * Marks at most `limit` unread notifications of the inbox up to and including `upTo`, oldest first. `more` is true when there
   * were at least `limit` of them, so that the caller asks again.
   */
  markReadUpTo(owner: NotificationOwner, upTo: string, at: string, limit: number, io?: IoContext): Promise<{ readonly marked: number; readonly more: boolean }>
  /** False when the owner has no such notification. Archiving an archived one again changes nothing. */
  archive(owner: NotificationOwner, id: string, io?: IoContext): Promise<boolean>
  /** What the owner chose. A type and channel without a row have the definition's default. */
  preferences(owner: NotificationOwner, io?: IoContext): Promise<readonly NotificationPreference[]>
  /** The choices of several recipients for one type and channel, by recipient. */
  preferencesOf(scopeId: string, type: string, channel: string, recipientIds: readonly string[], io?: IoContext): Promise<ReadonlyMap<string, boolean>>
  setPreference(owner: NotificationOwner, preference: NotificationPreference, at: string, io?: IoContext): Promise<void>
  /** Deletes at most `limit` notifications that expired before `now` and no legal hold keeps. Returns how many. */
  prune(now: string, limit: number, io?: IoContext): Promise<number>
}

export const NOTIFICATION_STORE_IO: IoSpec<NotificationStore> = Object.freeze({
  insert: 1, get: 2, list: 2, countUnread: 2, markRead: 3, markReadUpTo: 4, archive: 2, preferences: 1, preferencesOf: 4, setPreference: 3, prune: 2,
})

/** A notification as its recipient, or a channel, sees it. */
export interface NotificationView {
  readonly id: string
  readonly type: string
  /** The version of `payload`: the current one of the definition. */
  readonly version: number
  /** Null when the stored payload cannot be read: its type is no longer defined, or an upcaster or the schema refused it. */
  readonly payload: unknown
  readonly subject?: { readonly type: string; readonly id: string }
  readonly createdAt: string
  readonly read: boolean
  readonly readAt: string | null
  readonly archived: boolean
}

export interface NotificationChannelMessage {
  readonly notification: NotificationView
  readonly recipientId: string
  readonly scopeId: string
  /** The same on every attempt. Pass it to the provider when it accepts one: a crash after the send sends again. */
  readonly idempotencyKey: string
}

/** One way to reach a person outside the application, such as email. The application implements it; a rejection is retried. */
export interface NotificationChannelPort {
  send(message: NotificationChannelMessage, io?: IoContext): Promise<void>
}
