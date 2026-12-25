import { ConfigurationError, FrameworkCoreError, ValidationError } from "../domain/errors"
import type { RequestContext } from "../domain/requestContext"
import { defaultEntityNamespace } from "../entity/entityNamespace"
import { systemClock, type Clock } from "../kernel/clock"
import { commitOnlyEffect, type CommitOnlyEffect } from "../operation/operationEffect"
import { waitForBestEffort } from "../resilience/bestEffort"
import { emitTelemetry, type TelemetryPort } from "../telemetry/telemetry"
import { publishLiveSignals, type LiveBus, type LiveMessage } from "./liveBus"
import { LIVE_ENTITY_LIST_TOPIC, LIVE_ENTITY_RECORD_TOPIC } from "./liveEntityTopics"
import { defineLiveTopic, liveTopicKey, type LiveTopic } from "./liveTopic"

/** An entity as its topics name it. A compiled entity definition is one. */
export interface LiveEntityRef {
  readonly moduleKey: string
  readonly entity: { readonly name: string; readonly namespace?: string }
}

/** Who may be told about an entity. `entityLiveAccess` of `@xonava/adapters/http` builds it from the entity's own read routes. */
export interface LiveEntityAccess {
  readonly entity: LiveEntityRef
  /** May this caller read the list? Only `true` admits; a `ForbiddenError` or `NotFoundError` also means "no". */
  readonly list: (context: RequestContext, io: { readonly signal: AbortSignal }) => boolean | Promise<boolean>
  /** May this caller read this record? As `list`. It must refuse an id that is not written as the record's own primary key. */
  readonly record: (context: RequestContext, id: string, io: { readonly signal: AbortSignal }) => boolean | Promise<boolean>
}

/** Records one change signals by id. Above it only the list is signalled. */
export const MAX_LIVE_CHANGED_RECORDS = 100

const CHANGED = "changed"
/** Any id a primary key can hold; `liveTopicKey` bounds its length and refuses text that is not well formed. */
const anyText = (): boolean => true
const nobody = (): boolean => false
// Only their keys are used, by publishers. They admit nobody, so a hub that is given one of them by mistake refuses everyone.
const listKeys = defineLiveTopic({ name: LIVE_ENTITY_LIST_TOPIC, params: { entity: anyText }, authorize: nobody })
const recordKeys = defineLiveTopic({ name: LIVE_ENTITY_RECORD_TOPIC, params: { entity: anyText, id: anyText }, authorize: nobody })

/** The key clients name the entity by: `<module>:<entity>`, or `<module>:<namespace>:<entity>`. */
export function liveEntityKey(ref: LiveEntityRef): string {
  return defaultEntityNamespace(ref.moduleKey, ref.entity)
}

/**
 * The two topics of every given entity, for the `topics` of a hub: `entity.list` and `entity.record`. An entity that is not given
 * does not exist for clients.
 */
export function defineEntityLiveTopics(entities: readonly LiveEntityAccess[]): readonly LiveTopic[] {
  const known = new Map<string, LiveEntityAccess>()
  for (const access of entities) {
    const key = liveEntityKey(access.entity)
    if (typeof access.list !== "function" || typeof access.record !== "function") throw new ConfigurationError(`Live topics of "${key}" refused: they need a list and a record check, or anyone could subscribe. Fix: pass entityLiveAccess(definition, runtime).`)
    if (known.has(key)) throw new ConfigurationError(`Live topics refused: the entity "${key}" is given twice. Fix: pass each entity once.`)
    // A key too long for a topic would be refused only when the first change is signalled.
    liveTopicKey(listKeys, { entity: key })
    known.set(key, access)
  }
  const isKnown = (key: string): boolean => known.has(key)
  return Object.freeze([
    defineLiveTopic({ name: LIVE_ENTITY_LIST_TOPIC, params: { entity: isKnown }, authorize: (context, { entity }, io) => known.get(entity)!.list(context, io) }),
    defineLiveTopic({ name: LIVE_ENTITY_RECORD_TOPIC, params: { entity: isKnown, id: anyText }, authorize: (context, { entity, id }, io) => known.get(entity)!.record(context, id, io) }),
  ])
}

/** What one committed piece of work changed in one entity. */
export interface LiveEntityChange {
  readonly entity: LiveEntityRef
  /** The changed records' primary keys. Up to `MAX_LIVE_CHANGED_RECORDS` are signalled one by one; with more, only the list is. */
  readonly ids?: readonly string[]
}

/**
 * The signals of a change: one for the list and one for each record. The list signal carries no id, because its subscribers may not
 * be allowed to read the record. An id that fits no topic is left out: nobody can have subscribed to it.
 */
export function liveEntityMessages(change: LiveEntityChange): readonly LiveMessage[] {
  const entity = liveEntityKey(change.entity)
  const messages: LiveMessage[] = [{ topic: liveTopicKey(listKeys, { entity }), kind: CHANGED }]
  const ids = new Set(change.ids)
  if (ids.size > MAX_LIVE_CHANGED_RECORDS) return messages
  for (const id of ids) {
    try { messages.push({ topic: liveTopicKey(recordKeys, { entity, id }), kind: CHANGED }) } catch (error) { if (!(error instanceof ValidationError)) throw error }
  }
  return messages
}

export interface PublishLiveChangeOptions {
  /**
   * Retires cached answers first. A client reads again as soon as it is told, so a signal sent before this would be answered from
   * the old cache. When it fails nothing is signalled.
   */
  readonly invalidate?: () => Promise<void>
  readonly telemetry?: TelemetryPort
  readonly clock?: Clock
}

/** Signals a committed change. It never throws, and each of its two steps is waited for a bounded time. Call it after the commit. */
export async function publishLiveChange(bus: Pick<LiveBus, "publish">, scopeId: string, change: LiveEntityChange, options: PublishLiveChangeOptions = {}): Promise<void> {
  try {
    if (options.invalidate) await waitForBestEffort(options.invalidate())
    await publishLiveSignals(bus, scopeId, liveEntityMessages(change), options)
  } catch (error) {
    emitTelemetry(options.telemetry, { name: "live.publish.failed", severity: "warn", timestamp: (options.clock ?? systemClock).now(), attributes: { errorCode: error instanceof FrameworkCoreError ? error.code : "UNKNOWN" } })
  }
}

export interface LiveChangeEffectOptions extends PublishLiveChangeOptions {
  readonly bus: Pick<LiveBus, "publish">
  readonly change: LiveEntityChange
  /** The scope of the change. Default: the scope of the operation's request. Required for an operation without one. */
  readonly scopeId?: string
}

/**
 * The signal of a write that does not go through a generated route: `await operation.addEffect(liveChangeEffect({ ... }))`. It runs
 * once, after the commit, and is dropped with a rollback. Give one effect all the ids of the operation.
 */
export function liveChangeEffect(options: LiveChangeEffectOptions): CommitOnlyEffect {
  const { bus, change, scopeId, ...publishing } = options
  return commitOnlyEffect({
    name: "live.entity-changed",
    run: async (context) => {
      const scope = scopeId ?? context.request?.scopeId
      if (scope === undefined) throw new ConfigurationError("Live change not signalled: the operation has no request, so its scope is unknown. Fix: pass scopeId to liveChangeEffect.")
      await publishLiveChange(bus, scope, change, publishing)
    },
  })
}
