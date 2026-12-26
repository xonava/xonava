import { assertIdentityAllowsOperation } from "../domain/principalRestriction"
import { ConfigurationError, NotFoundError, UnauthorizedError, ValidationError } from "../domain/errors"
import { pageFromRows } from "../domain/adminPaging"
import { encodeExecutionScopeId } from "../domain/executionScope"
import type { RequestContext } from "../domain/requestContext"
import type { EventEnvelope } from "../events/eventEnvelope"
import type { EventPublisher } from "../events/durability/outboxStore"
import { createDurableOutboxRecord } from "../events/durability/outbox"
import type { RetentionPrune } from "../execution/retentionRunner"
import { systemClock, type Clock } from "../kernel/clock"
import type { IoContext } from "../operation/deadline"
import { defineLiveTopic, liveTopicKey } from "../live/liveTopic"
import type { LiveBus, LiveMessage } from "../live/liveBus"
import { frameworkCommandStage } from "../operation/frameworkCommands"
import { guardIo, mergeIoContext } from "../operation/ioGuard"
import { commitOnlyEffect } from "../operation/operationEffect"
import type { MutationOperationContext } from "../operation/operationContext"
import type { AtomicBatchPreparationContext } from "../operation/operationDefinition"
import { waitForBestEffort } from "../resilience/bestEffort"
import { emitTelemetry, type TelemetryPort } from "../telemetry/telemetry"
import { durableProvenanceFromRequest } from "../security/durableExecutionAuthority"
import { assertRetentionDays, decodeNotificationPayload, encodeNotificationPayload, INBOX_CHANNEL, isNotificationDefinition, type NotificationDefinition } from "./definition"
import { insertNotificationCommand } from "./records"
import { NOTIFICATION_STORE_IO, type NotificationChannelPort, type NotificationOwner, type NotificationRecord, type NotificationStore, type NotificationView } from "./types"

const DEFAULT_PRUNE_LIMIT = 500

/** Recipients of one `notify` call. Reach more from a job that calls it once per page of them. */
export const MAX_NOTIFICATION_RECIPIENTS = 100
/** The outbox event of one notification on one channel. Its payload is `{ id, channel }`. */
export const NOTIFICATION_DELIVERY_EVENT_TYPE = "xonava.notifications.deliver"

/** The kind of the live message that tells a recipient's connections to read their notifications again. */
export const NOTIFICATION_LIVE_KIND = "notification"
/**
 * The live topic of a person's own notifications, for the `topics` of a live hub. Its one parameter, `recipient`, is a principal id,
 * and only that person is admitted: the subject of the connection, as for the inbox itself.
 */
export const notificationLiveTopic = defineLiveTopic({
  name: "xonava.notifications",
  params: { recipient: (value) => value.length <= 255 },
  authorize: ({ identity: { subject } }, { recipient }) => subject.kind !== "anonymous" && subject.id === recipient,
})

const DEFAULT_RETENTION_DAYS = 90
const DEFAULT_UNREAD_LIMIT = 99
const DEFAULT_PAGE = 50
const MAX_PAGE = 100
const MAX_NAME = 255
const MAX_SUBJECT_TYPE = 128
/** `read-all` marks at most this many in one call, in steps, so that it never holds a long write. */
const MARK_STEP = 500
const MARK_STEPS = 20
const DAY_MS = 86_400_000

export const NOTIFICATION_ACTIONS = ["list", "unread-count", "read", "read-all", "archive", "preferences.list", "preferences.set"] as const
export type NotificationAction = (typeof NOTIFICATION_ACTIONS)[number]
/** What an API key needs as an `operation:` scope to notify outside an operation. */
export const NOTIFY_OPERATION_KEY = "xonava.notifications.notify"
export const notificationOperationKey = (action: NotificationAction): string => `xonava.notifications.${action}`

export interface NotificationPreferenceView {
  readonly type: string
  readonly channel: string
  readonly enabled: boolean
  /** A mandatory type cannot be switched off. */
  readonly mandatory: boolean
}

export interface NotificationResults {
  readonly list: { readonly rows: readonly NotificationView[]; readonly nextCursor: string | null }
  /** `more` is true when there are more than `count`: show "99+". */
  readonly "unread-count": { readonly count: number; readonly more: boolean }
  readonly read: { readonly id: string }
  /** `complete` is false when more remain than one call marks: call it again with the same `upTo`. */
  readonly "read-all": { readonly marked: number; readonly complete: boolean }
  readonly archive: { readonly id: string }
  readonly "preferences.list": { readonly rows: readonly NotificationPreferenceView[] }
  readonly "preferences.set": NotificationPreferenceView
}

export interface NotifyInput {
  readonly type: string
  /** Principal ids of the operation's scope. The framework cannot know who belongs to a scope: the application decides it. */
  readonly recipients: readonly string[]
  readonly payload: unknown
  /** What makes a repeat of this call the same notification, such as the id of the event it tells about. */
  readonly dedupeKey: string
  /** What the notification is about. Erasing that resource removes the notification. */
  readonly subject?: { readonly type: string; readonly id: string }
}

export interface CreateNotificationsOptions {
  /** Values that `defineNotification` returned. */
  readonly definitions: readonly NotificationDefinition[]
  readonly store: NotificationStore
  /** An implementation of every channel a definition names, except `inbox`. */
  readonly channels?: Readonly<Record<string, NotificationChannelPort>>
  /** How long a notification is kept when its definition does not say. Default 90. */
  readonly retentionDays?: number
  /** The highest exact unread count. Default 99, at most 1000. */
  readonly unreadCountLimit?: number
  /**
   * Tells a recipient's open connections that something changed, after commit and best effort: `{ topic, kind, id }`, never the
   * payload. An operation that notifies then needs the `deferredExecution` runtime capability.
   */
  readonly live?: Pick<LiveBus, "publish">
  /** Hears of a live signal that could not be sent after a read or an archive. */
  readonly telemetry?: TelemetryPort
  readonly clock?: Clock
  /** Unique text for an id. Default `crypto.randomUUID`. */
  readonly id?: () => string
}

/** The operation whose work the notification belongs to, or the frozen context of a caller that has no other work to commit. */
export type NotifyFrom = MutationOperationContext | AtomicBatchPreparationContext<never> | RequestContext

export interface NotificationCall extends IoContext {
  /** The frozen context of the caller. The scope and the recipient come from here and from nowhere else. */
  readonly request: RequestContext
}

export interface Notifications {
  /**
   * Writes one notification per recipient. Given an operation, they commit with its work or not at all. Given a request context
   * (`createCallerContext` makes one from a scope and a principal), there is no other work: they are written at once. A type that
   * also uses a channel other than the inbox needs an operation, because its delivery goes through the outbox.
   */
  notify(from: NotifyFrom, input: NotifyInput): Promise<void>
  /** One action of a recipient on their own notifications and preferences. */
  run<A extends NotificationAction>(action: A, input: unknown, call: NotificationCall): Promise<NotificationResults[A]>
  /** Register with the outbox relay: it sends the notifications of the other channels. Every other event is ignored. */
  readonly publisher: EventPublisher
  /** Deletes expired notifications, for the retention runner. */
  retentionPrune(options?: { readonly limit?: number }): RetentionPrune
}

const invalid = (message: string): never => { throw new ValidationError(message) }

type Input = Readonly<Record<string, unknown>>

function only(input: unknown, keys: readonly string[]): Input {
  const value = input ?? {}
  if (typeof value !== "object" || Array.isArray(value)) return invalid("The input must be an object")
  const unknown = Object.keys(value).filter((key) => !keys.includes(key))
  return unknown.length === 0 ? (value as Input) : invalid(`Unknown field: ${unknown.join(", ").slice(0, 100)}`)
}

const text = (value: unknown, name: string, max = MAX_NAME): string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max && value.isWellFormed() && !value.includes("\0") ? value : invalid(`${name} must be a string of 1 to ${max} characters`)

const flag = (value: unknown, name: string): boolean => (value === undefined ? false : typeof value === "boolean" ? value : invalid(`${name} must be true or false`))

const ID = /^ntf_[0-9a-z]{9}[0-9a-z]{1,40}$/
const idOf = (value: unknown, name: string): string => (typeof value === "string" && ID.test(value) ? value : invalid(`${name} must be the id of a notification`))

/** Sorts by creation time, in every database: digits before lower case letters, and one length for the time. */
export function notificationId(at: Date, unique: string): string {
  return `ntf_${at.getTime().toString(36).padStart(9, "0")}${unique.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 40)}`
}

/** The owner a request acts for: its subject, in its scope. An anonymous caller has no inbox. */
function ownerOf(request: RequestContext): NotificationOwner {
  const { subject } = request.identity
  if (subject.kind === "anonymous") throw new UnauthorizedError()
  return { scopeId: encodeExecutionScopeId(request.scope), tenantId: request.scope.kind === "tenant" ? request.scope.tenantId : null, recipientId: subject.id }
}

export function createNotifications(options: CreateNotificationsOptions): Notifications {
  const { store, live, telemetry, clock = systemClock, unreadCountLimit = DEFAULT_UNREAD_LIMIT } = options
  const unique = options.id ?? (() => crypto.randomUUID())
  const retentionDays = assertRetentionDays(options.retentionDays ?? DEFAULT_RETENTION_DAYS, "The notification service")
  if (!Number.isSafeInteger(unreadCountLimit) || unreadCountLimit < 1 || unreadCountLimit > 1000) throw new ConfigurationError("unreadCountLimit must be a whole number from 1 to 1000.")

  const channels = new Map(Object.entries(options.channels ?? {}))
  const definitions = new Map<string, NotificationDefinition>()
  for (const definition of options.definitions) {
    if (!isNotificationDefinition(definition)) throw new ConfigurationError("A notification definition was not made by defineNotification, so it was not validated. Fix: pass the value defineNotification returned, unchanged.")
    if (definitions.has(definition.type)) throw new ConfigurationError(`Notification ${definition.type} is defined twice. Fix: define each type once.`)
    for (const channel of Object.keys(definition.channels)) {
      if (channel !== INBOX_CHANNEL && typeof channels.get(channel)?.send !== "function") throw new ConfigurationError(`Notification ${definition.type} uses channel ${channel}, which has no implementation. Fix: pass one in channels.`)
    }
    definitions.set(definition.type, definition)
  }
  if (definitions.size === 0) throw new ConfigurationError("Notifications need at least one definition.")
  if (channels.has(INBOX_CHANNEL)) throw new ConfigurationError("The inbox channel is the framework's own and takes no implementation. Fix: remove inbox from `channels`.")

  const stored = (io: IoContext | undefined): NotificationStore => guardIo(store, NOTIFICATION_STORE_IO, { clock, ...(io === undefined ? {} : { io }) })
  const isOn = (definition: NotificationDefinition, channel: string, chosen: boolean | undefined): boolean => definition.mandatory || (chosen ?? definition.channels[channel] === "on")

  /** A recipient whose topic is longer than a bus carries (a very long id in a non-Latin script) gets no signal; nobody can subscribe to it either. */
  const signals = (recipientId: string, id?: string): LiveMessage[] => {
    let topic: string
    try { topic = liveTopicKey(notificationLiveTopic, { recipient: recipientId }) } catch { return [] }
    return [{ topic, kind: NOTIFICATION_LIVE_KIND, ...(id === undefined ? {} : { id }) }]
  }

  /** Other tabs of the recipient read again. */
  const changed = (owner: NotificationOwner, id?: string): Promise<void> => signal(owner.scopeId, signals(owner.recipientId, id))

  /** The change is done, so a failure here is only reported. */
  async function signal(scopeId: string, messages: readonly LiveMessage[]): Promise<void> {
    if (live === undefined || messages.length === 0) return
    try {
      await waitForBestEffort(live.publish(scopeId, messages))
    } catch (error) {
      emitTelemetry(telemetry, { name: "notification.live.failed", severity: "warn", timestamp: clock.now(), attributes: { errorClass: error instanceof Error ? error.name : "Unknown" } })
    }
  }

  async function viewOf(record: NotificationRecord, strict: boolean): Promise<NotificationView> {
    const definition = definitions.get(record.type)
    let payload: unknown = null
    let version = record.payloadVersion
    if (definition !== undefined) {
      try {
        payload = await decodeNotificationPayload(definition, record.payloadVersion, record.payload)
        version = definition.version
      } catch (error) {
        // One unreadable payload must not hide the rest of an inbox. A channel never gets one.
        if (strict) throw error
      }
    } else if (strict) throw new ConfigurationError(`Notification ${record.type} is not defined, so it cannot be sent. Fix: keep its definition until its deliveries are done.`)
    return {
      id: record.id, type: record.type, version, payload,
      ...(record.subjectType === null || record.subjectId === null ? {} : { subject: { type: record.subjectType, id: record.subjectId } }),
      createdAt: record.createdAt, read: !record.unread, readAt: record.readAt, archived: record.folder === "archive",
    }
  }

  async function notify(from: NotifyFrom, input: NotifyInput): Promise<void> {
    const { type, recipients, payload, dedupeKey, subject } = only(input, ["type", "recipients", "payload", "dedupeKey", "subject"]) as unknown as NotifyInput
    const definition = definitions.get(type) ?? invalid(`Unknown notification type: ${String(type).slice(0, 100)}. Fix: pass its definition to createNotifications.`)
    if (!Array.isArray(recipients) || recipients.length > MAX_NOTIFICATION_RECIPIENTS) throw new ValidationError(`recipients must list at most ${MAX_NOTIFICATION_RECIPIENTS} principal ids. Fix: notify more from a job, one page of recipients at a time.`)
    // One order for every caller, so that two calls with the same recipients never wait for each other in turns.
    const to = [...new Set(recipients.map((recipient) => text(recipient, "Each recipient")))].sort()
    text(dedupeKey, "dedupeKey")
    if (subject !== undefined) { text(subject.type, "subject.type", MAX_SUBJECT_TYPE); text(subject.id, "subject.id") }
    const json = await encodeNotificationPayload(definition, payload)
    const operation = "authority" in from ? undefined : from
    const request = "authority" in from ? from : from.request
    if (request === undefined) throw new ConfigurationError("A notification needs an operation with a request, because its scope comes from there. Fix: run the operation with a request context.")
    const external = Object.keys(definition.channels).filter((channel) => channel !== INBOX_CHANNEL)
    if (operation === undefined) {
      assertIdentityAllowsOperation(request.identity, NOTIFY_OPERATION_KEY)
      if (external.length > 0) throw new ConfigurationError(`Notification ${type} uses channel ${external[0]}, which is sent through the outbox of an operation. Fix: call notify inside an operation, or define a type with only the inbox.`)
    }
    if (to.length === 0) return
    const { scopeId, tenantId } = { scopeId: encodeExecutionScopeId(request.scope), tenantId: request.scope.kind === "tenant" ? request.scope.tenantId : null }
    const io = operation === undefined ? { signal: request.signal } : { signal: operation.signal, deadline: operation.deadline }
    const hasInbox = Object.hasOwn(definition.channels, INBOX_CHANNEL)
    const at = (operation?.services.clock ?? clock).now()
    const stage = operation === undefined ? undefined : frameworkCommandStage(operation)
    const bound = operation === undefined ? stored(io) : stage === undefined && "persistence" in operation && typeof operation.addDurableEffect === "function" ? store.bind?.(operation.persistence) : undefined
    if (stage === undefined && bound === undefined) {
      throw new ConfigurationError('A notification must commit with the work it tells about, and this operation gives no way to do that. Fix: on PostgreSQL and MySQL call notify in execute() of a mutation; on D1 call it in prepare() of an operation with commands: "semantic".')
    }
    const chosen = hasInbox && !definition.mandatory ? await (bound ?? stored(io)).preferencesOf(scopeId, type, INBOX_CHANNEL, to, io) : new Map<string, boolean>()

    const records = to.flatMap((recipientId): NotificationRecord[] => {
      const inInbox = hasInbox && isOn(definition, INBOX_CHANNEL, chosen.get(recipientId))
      if (!inInbox && external.length === 0) return []
      return [{
        id: notificationId(at, unique()), scopeId, tenantId, recipientId, type, payloadVersion: definition.version, payload: json,
        subjectType: subject?.type ?? null, subjectId: subject?.id ?? null, dedupeKey, folder: inInbox ? "inbox" : "none", unread: true,
        createdAt: at.toISOString(), readAt: null, expiresAt: new Date(at.getTime() + (definition.retention?.days ?? retentionDays) * DAY_MS).toISOString(),
      }]
    })
    if (records.length === 0) return
    let ids: readonly string[]
    if (bound !== undefined) ids = await bound.insert(records, io)
    else {
      stage!(records.map(insertNotificationCommand))
      // A batch does not tell which rows were duplicates. The event of one names a notification that was never stored, and is then done.
      ids = records.map((record) => record.id)
    }
    for (const id of ids) {
      for (const channel of external) {
        operation!.addDurableEffect({
          name: "notification-delivery",
          outbox: createDurableOutboxRecord({
            type: NOTIFICATION_DELIVERY_EVENT_TYPE, version: 1, scope: request.scope, scopeId: request.scopeId, tenantId,
            aggregateType: "xonava.notification", aggregateId: id, payload: { id, channel }, idempotencyKey: `${id}:${channel}`,
            correlationId: request.correlationId, ...(request.causationId === undefined ? {} : { causationId: request.causationId }),
            producer: { service: "xonava.notifications" }, provenance: durableProvenanceFromRequest(request),
          }),
        })
      }
    }
    const kept = new Set(ids)
    const messages = records.filter((record) => record.folder === "inbox" && kept.has(record.id)).flatMap((record) => signals(record.recipientId, record.id))
    if (operation === undefined) await signal(scopeId, messages)
    else if (live !== undefined && messages.length > 0) await operation.addEffect(commitOnlyEffect({ name: "notification-live", run: () => waitForBestEffort(live.publish(scopeId, messages)) }))
  }

  async function deliver(envelope: EventEnvelope, signal?: AbortSignal, io?: IoContext): Promise<void> {
    if (envelope.eventType !== NOTIFICATION_DELIVERY_EVENT_TYPE) return
    const { id, channel } = envelope.payload
    if (envelope.payloadVersion !== 1 || typeof id !== "string" || typeof channel !== "string") throw new ValidationError("A notification delivery event is malformed.")
    const work = mergeIoContext(io, signal === undefined ? undefined : { signal })
    const reader = stored(work)
    const record = await reader.get(envelope.scopeId, id)
    // Never stored (a duplicate in a batch), erased or expired; or the recipient has dealt with it already.
    if (record === null || record.folder === "archive") return
    const definition = definitions.get(record.type)
    if (definition !== undefined) {
      // A channel the definition dropped since is done too.
      if (!Object.hasOwn(definition.channels, channel) || channel === INBOX_CHANNEL) return
      // Read now and not when it was written, so that switching a channel off also stops what is still waiting.
      if (!definition.mandatory && !isOn(definition, channel, (await reader.preferencesOf(record.scopeId, record.type, channel, [record.recipientId])).get(record.recipientId))) return
    }
    const notification = await viewOf(record, true)
    await channels.get(channel)!.send({ notification, recipientId: record.recipientId, scopeId: record.scopeId, idempotencyKey: `${id}:${channel}` }, work)
  }

  const notFound = (): never => { throw new NotFoundError("Notification not found") }

  const actions: { readonly [A in NotificationAction]: (raw: unknown, owner: NotificationOwner, reader: NotificationStore) => Promise<NotificationResults[A]> } = {
    async list(raw, owner, reader) {
      const input = only(raw, ["unread", "archived", "after", "limit"])
      const limit = input.limit ?? DEFAULT_PAGE
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE) return invalid(`limit must be a whole number from 1 to ${MAX_PAGE}`)
      const unreadOnly = flag(input.unread, "unread")
      const folder = flag(input.archived, "archived") ? "archive" : "inbox"
      const rows = await reader.list(owner, { folder, unreadOnly, limit: limit + 1, ...(input.after === undefined ? {} : { before: idOf(input.after, "after") }) })
      const page = pageFromRows(rows, limit, (row) => row.id)
      return { rows: await Promise.all(page.items.map((row) => viewOf(row, false))), nextCursor: page.nextCursor }
    },
    async "unread-count"(raw, owner, reader) {
      only(raw, [])
      const found = await reader.countUnread(owner, unreadCountLimit + 1)
      return { count: Math.min(found, unreadCountLimit), more: found > unreadCountLimit }
    },
    async read(raw, owner, reader) {
      const id = idOf(only(raw, ["id"]).id, "id")
      if (!(await reader.markRead(owner, id, clock.now().toISOString()))) return notFound()
      await changed(owner, id)
      return { id }
    },
    async "read-all"(raw, owner, reader) {
      const upTo = idOf(only(raw, ["upTo"]).upTo, "upTo")
      const at = clock.now().toISOString()
      let marked = 0
      let complete = false
      for (let step = 0; step < MARK_STEPS && !complete; step++) {
        const result = await reader.markReadUpTo(owner, upTo, at, MARK_STEP)
        marked += result.marked
        complete = !result.more
      }
      if (marked > 0) await changed(owner)
      return { marked, complete }
    },
    async archive(raw, owner, reader) {
      const id = idOf(only(raw, ["id"]).id, "id")
      if (!(await reader.archive(owner, id))) return notFound()
      await changed(owner, id)
      return { id }
    },
    async "preferences.list"(raw, owner, reader) {
      only(raw, [])
      const chosen = new Map((await reader.preferences(owner)).map((row) => [`${row.type} ${row.channel}`, row.enabled]))
      return {
        rows: [...definitions.values()].flatMap((definition) => Object.keys(definition.channels).map((channel) => ({
          type: definition.type, channel, enabled: isOn(definition, channel, chosen.get(`${definition.type} ${channel}`)), mandatory: definition.mandatory,
        }))),
      }
    },
    async "preferences.set"(raw, owner, reader) {
      const input = only(raw, ["type", "channel", "enabled"])
      const type = text(input.type, "type", 100)
      const channel = text(input.channel, "channel", 50)
      const definition = definitions.get(type)
      if (definition === undefined || !Object.hasOwn(definition.channels, channel)) return invalid("Unknown notification type or channel")
      if (typeof input.enabled !== "boolean") return invalid("enabled must be true or false")
      if (definition.mandatory && !input.enabled) return invalid(`Notification ${type} is mandatory and cannot be switched off`)
      if (!definition.mandatory) await reader.setPreference(owner, { type, channel, enabled: input.enabled }, clock.now().toISOString())
      return { type, channel, enabled: input.enabled, mandatory: definition.mandatory }
    },
  }

  return Object.freeze({
    notify,
    async run<A extends NotificationAction>(action: A, input: unknown, call: NotificationCall): Promise<NotificationResults[A]> {
      if (!NOTIFICATION_ACTIONS.includes(action)) throw new ValidationError("Unknown notification action")
      const { request, signal, deadline } = call
      assertIdentityAllowsOperation(request.identity, notificationOperationKey(action))
      const owner = ownerOf(request)
      const io = mergeIoContext({ signal: request.signal }, { ...(signal === undefined ? {} : { signal }), ...(deadline === undefined ? {} : { deadline }) })
      return actions[action](input, owner, stored(io))
    },
    publisher: Object.freeze({ publish: deliver }),
    retentionPrune({ limit = DEFAULT_PRUNE_LIMIT }: { readonly limit?: number } = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new ConfigurationError("Notification retention needs a limit of 1 to 10000.")
      return { name: "notifications", limit, run: async (batch: number, io?: IoContext) => ({ deleted: await store.prune(clock.now().toISOString(), batch, io) }) }
    },
  })
}
