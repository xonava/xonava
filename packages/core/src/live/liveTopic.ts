import { ConfigurationError, ValidationError } from "../domain/errors"
import type { RequestContext } from "../domain/requestContext"
import { MAX_LIVE_TOPIC_LENGTH } from "./liveMessage"

export const MAX_LIVE_PARAM_LENGTH = 256
const TOPIC_NAME = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/
const PARAM_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/
const MAX_TOPIC_NAME_LENGTH = 64

export interface LiveTopicDefinition<P extends string> {
  /** Lower-case words separated by `.`, `-` or `_`, at most 64 characters. */
  readonly name: string
  /** Each parameter and the check of its text. All are required, and no other is accepted. `liveId` fits most ids. */
  readonly params: Readonly<Record<P, (value: string) => boolean>>
  /**
   * May this caller know that something under these parameters changed? Only `true` admits. Asked when a client subscribes and again
   * at every recheck, with the caller's current context: use the application's own permission check here (`admitModuleAction`, or an
   * authorized read of the record). `signal` aborts at the time limit of the check.
   */
  readonly authorize: (context: RequestContext, params: Readonly<Record<P, string>>, io: { readonly signal: AbortSignal }) => boolean | Promise<boolean>
}

/** A declared topic. Only the object `defineLiveTopic` returned is accepted; a copy or a cast is refused. */
export interface LiveTopic<P extends string = string> {
  readonly name: string
  readonly params: Readonly<Record<P, (value: string) => boolean>>
  authorize(context: RequestContext, params: Readonly<Record<P, string>>, io: { readonly signal: AbortSignal }): boolean | Promise<boolean>
}

const definedTopics = new WeakSet<object>()

/** The usual check of an id parameter: 1 to 128 letters, digits, `_`, `.`, `:` and `-`. */
export function liveId(value: string): boolean {
  return /^[A-Za-z0-9_.:-]{1,128}$/.test(value)
}

/** Declares what clients may subscribe to. A topic no hub was given does not exist for its clients. */
export function defineLiveTopic<P extends string>(definition: LiveTopicDefinition<P>): LiveTopic<P> {
  const { name, params, authorize } = definition
  if (typeof name !== "string" || name.length > MAX_TOPIC_NAME_LENGTH || !TOPIC_NAME.test(name)) throw new ConfigurationError(`Live topic refused: its name must be lower-case words separated by ".", "-" or "_", at most ${MAX_TOPIC_NAME_LENGTH} characters. Fix: rename it, for example "orders.changed".`)
  if (typeof authorize !== "function") throw new ConfigurationError(`Live topic "${name}" refused: it has no authorize function, so nobody could be admitted. Fix: pass authorize(context, params).`)
  if (!params || typeof params !== "object") throw new ConfigurationError(`Live topic "${name}" refused: its params are missing. Fix: pass an object with one check per parameter, or {} for none.`)
  for (const [key, check] of Object.entries(params)) {
    if (!PARAM_NAME.test(key) || typeof check !== "function") throw new ConfigurationError(`Live topic "${name}" refused: parameter "${key}" needs a plain name and a check function. Fix: write ${key}: liveId, or your own function.`)
  }
  const topic = Object.freeze({ name, params: Object.freeze({ ...params }), authorize }) as LiveTopic<P>
  definedTopics.add(topic)
  return topic
}

/** The parameters as a frozen record with exactly the declared keys, or undefined. */
function acceptParams(topic: LiveTopic, given: unknown): Readonly<Record<string, string>> | undefined {
  if (!given || typeof given !== "object" || Array.isArray(given)) return undefined
  const names = Object.keys(topic.params)
  if (Object.keys(given).length !== names.length) return undefined
  const accepted: Record<string, string> = {}
  for (const name of names) {
    const value: unknown = Object.hasOwn(given, name) ? (given as Record<string, unknown>)[name] : undefined
    if (typeof value !== "string" || value.length === 0 || value.length > MAX_LIVE_PARAM_LENGTH || !value.isWellFormed()) return undefined
    try { if (topic.params[name]!(value) !== true) return undefined } catch { return undefined }
    accepted[name] = value
  }
  return Object.freeze(accepted)
}

function canonicalKey(name: string, params: Readonly<Record<string, string>>): string | undefined {
  // Names and values are encoded, so "?", "&" and "=" only ever separate: two different topics never share a key.
  const query = Object.keys(params).sort().map((key) => `${key}=${encodeURIComponent(params[key]!)}`).join("&")
  const key = query === "" ? name : `${name}?${query}`
  return key.length > MAX_LIVE_TOPIC_LENGTH ? undefined : key
}

/**
 * The canonical topic of a `LiveMessage`. Publishers and the hub both use this function, so a message reaches exactly the
 * subscriptions to the same topic and parameters.
 */
export function liveTopicKey<P extends string>(topic: LiveTopic<P>, params: Readonly<Record<P, string>>): string {
  if (!definedTopics.has(topic)) throw new ConfigurationError("Live topic refused: it was not made by defineLiveTopic. Fix: pass the topic object itself, not a copy.")
  const accepted = acceptParams(topic, params)
  const key = accepted && canonicalKey(topic.name, accepted)
  if (key === undefined) throw new ValidationError(`Live topic "${topic.name}" refused: its parameters are not valid. Fix: pass exactly the declared parameters, each accepted by its check.`)
  return key
}

export interface ResolvedLiveTopic {
  readonly key: string
  readonly topic: LiveTopic
  readonly params: Readonly<Record<string, string>>
}

/** The topics one hub serves. `resolve` answers undefined for an unknown name and for invalid parameters alike. */
export class LiveTopicRegistry {
  private readonly topics = new Map<string, LiveTopic>()

  constructor(topics: readonly LiveTopic[]) {
    for (const topic of topics) {
      if (!definedTopics.has(topic)) throw new ConfigurationError("Live hub refused: a topic was not made by defineLiveTopic. Fix: pass the objects defineLiveTopic returned.")
      if (this.topics.has(topic.name)) throw new ConfigurationError(`Live hub refused: two topics are named "${topic.name}". Fix: rename one.`)
      this.topics.set(topic.name, topic)
    }
  }

  resolve(name: string, given: unknown): ResolvedLiveTopic | undefined {
    const topic = this.topics.get(name)
    const params = topic && acceptParams(topic, given)
    const key = params && canonicalKey(name, params)
    return key === undefined ? undefined : { key, topic: topic!, params: params! }
  }

  /** The declared name, or `unknown`: a name a client made up must not become a telemetry value. */
  label(name: string): string {
    return this.topics.has(name) ? name : "unknown"
  }
}
