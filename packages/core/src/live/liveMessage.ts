import { ConfigurationError, ValidationError } from "../domain/errors"
import { waitForBestEffort } from "../resilience/bestEffort"
import type { LiveBus, LiveMessage } from "./liveBus"

export const MAX_LIVE_SCOPE_ID_LENGTH = 1024
export const MAX_LIVE_TOPIC_LENGTH = 512
export const MAX_LIVE_KIND_LENGTH = 64
export const MAX_LIVE_ID_LENGTH = 512
/** Messages one `publish` call may carry. */
export const MAX_LIVE_BATCH_MESSAGES = 1000

/** Kinds with this prefix are the framework's own control messages. A publish that carries one is refused. */
export const LIVE_CONTROL_KIND_PREFIX = "xonava.live."
const REVOKE_KIND = `${LIVE_CONTROL_KIND_PREFIX}revoke`
const GAP_KIND = `${LIVE_CONTROL_KIND_PREFIX}gap`
/** The scope of a gap: every scope. A scope id always has a prefix, so no scope can have this name. */
const EVERY_SCOPE = "*"

/** Whose connections to end, always within one scope. Exactly one of `principalId`, `sessionId` and `everyone` is given. */
export type LiveRevocation =
  | { readonly scopeId: string; readonly principalId: string; readonly sessionId?: undefined; readonly everyone?: undefined }
  | { readonly scopeId: string; readonly sessionId: string; readonly principalId?: undefined; readonly everyone?: undefined }
  | { readonly scopeId: string; readonly everyone: true; readonly principalId?: undefined; readonly sessionId?: undefined }

export type LiveControl = { readonly kind: "revoke"; readonly target: LiveRevocation } | { readonly kind: "gap" }

/**
 * The control messages this process made. Membership is by object identity, so a copy, a cast or a JSON round trip of one is an
 * ordinary message with a reserved kind, and is refused.
 */
const issuedControls = new WeakSet<LiveMessage>()

// Control characters and lone surrogates are refused, so a text has one encoding everywhere and its encoded size is bounded.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/

function text(value: unknown, field: string, max: number): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max || CONTROL_CHARACTER.test(value) || !value.isWellFormed()) {
    throw new ValidationError(`Live message refused: ${field} must be 1 to ${max} characters of well-formed text without control characters. Fix: pass a valid ${field}.`)
  }
}

const MESSAGE_FIELDS = new Set(["topic", "kind", "id"])

function snapshotMessage(message: LiveMessage): LiveMessage {
  if (!message || typeof message !== "object") throw new ValidationError("Live message refused: it is not an object. Fix: pass { topic, kind, id? }.")
  if (issuedControls.has(message)) return message
  // A signal never carries data, so an extra field is refused instead of being dropped.
  for (const field of Object.keys(message)) if (!MESSAGE_FIELDS.has(field)) throw new ValidationError("Live message refused: it has a field other than topic, kind and id. Fix: send no data; the client reads it through the normal route.")
  const { topic, kind, id } = message
  text(topic, "topic", MAX_LIVE_TOPIC_LENGTH)
  text(kind, "kind", MAX_LIVE_KIND_LENGTH)
  if (id !== undefined) text(id, "id", MAX_LIVE_ID_LENGTH)
  if (kind.startsWith(LIVE_CONTROL_KIND_PREFIX)) throw new ValidationError(`Live message refused: kinds that start with "${LIVE_CONTROL_KIND_PREFIX}" are reserved. Fix: use another kind, and revokeLiveConnections to end connections.`)
  return Object.freeze({ topic, kind, ...(id === undefined ? {} : { id }) })
}

/**
 * The check every bus runs on what it is asked to publish. Returns a frozen copy, so a later change by the caller is not sent. A
 * reserved kind passes only on the message object the framework itself made.
 */
export function validateLiveBatch(scopeId: string, messages: readonly LiveMessage[]): readonly LiveMessage[] {
  if (!Array.isArray(messages) || messages.length > MAX_LIVE_BATCH_MESSAGES) throw new ValidationError(`Live publish refused: messages must be an array of at most ${MAX_LIVE_BATCH_MESSAGES}. Fix: publish in smaller batches.`)
  const batch = Object.freeze(messages.map(snapshotMessage))
  if (scopeId === EVERY_SCOPE && batch.length > 0 && batch.every((message) => issuedControls.has(message) && message.kind === GAP_KIND)) return batch
  text(scopeId, "scopeId", MAX_LIVE_SCOPE_ID_LENGTH)
  if (scopeId === EVERY_SCOPE) throw new ValidationError("Live publish refused: a message belongs to one scope. Fix: pass the scopeId of the request context.")
  return batch
}

function control(message: LiveMessage): LiveMessage {
  Object.freeze(message)
  issuedControls.add(message)
  return message
}

function revocationMessage(target: LiveRevocation): LiveMessage {
  if (!target || typeof target !== "object") throw new ConfigurationError("Live revocation refused: no target was given. Fix: pass { scopeId, principalId }, { scopeId, sessionId } or { scopeId, everyone: true }.")
  text(target.scopeId, "scopeId", MAX_LIVE_SCOPE_ID_LENGTH)
  const given = [target.principalId !== undefined, target.sessionId !== undefined, target.everyone === true].filter(Boolean).length
  // An id that is unexpectedly undefined must not widen the revocation to the whole scope.
  if (given !== 1) throw new ConfigurationError("Live revocation refused: it must name exactly one of principalId, sessionId and everyone: true. Fix: pass one of them.")
  if (target.principalId !== undefined) {
    text(target.principalId, "principalId", MAX_LIVE_ID_LENGTH)
    return control({ topic: "principal", kind: REVOKE_KIND, id: target.principalId })
  }
  if (target.sessionId !== undefined) {
    text(target.sessionId, "sessionId", MAX_LIVE_ID_LENGTH)
    return control({ topic: "session", kind: REVOKE_KIND, id: target.sessionId })
  }
  return control({ topic: "everyone", kind: REVOKE_KIND })
}

/**
 * Ends connections on every process that listens to `bus`. For a process without a hub, such as a job worker; `hub.revoke` does the
 * same and also ends its own connections when the bus fails. Rejects when the bus fails: the other processes may then not know.
 */
export async function revokeLiveConnections(bus: Pick<LiveBus, "publish">, target: LiveRevocation): Promise<void> {
  const message = revocationMessage(target)
  await waitForBestEffort(bus.publish(target.scopeId, [message]))
}

/**
 * For a bus implementation: the batch to hand to its own listeners after it lost its subscription and has it again. Messages may
 * have been lost in between, so the hub tells every client to read again.
 */
export function liveGapBatch(): { readonly scopeId: string; readonly messages: readonly LiveMessage[] } {
  return { scopeId: EVERY_SCOPE, messages: Object.freeze([control({ topic: "gap", kind: GAP_KIND })]) }
}

/** What a control message asks for, or undefined for an ordinary message or one this process did not issue or decode. */
export function readLiveControl(scopeId: string, message: LiveMessage): LiveControl | undefined {
  if (!issuedControls.has(message)) return undefined
  if (message.kind === GAP_KIND) return { kind: "gap" }
  if (message.topic === "principal") return { kind: "revoke", target: { scopeId, principalId: message.id! } }
  if (message.topic === "session") return { kind: "revoke", target: { scopeId, sessionId: message.id! } }
  return { kind: "revoke", target: { scopeId, everyone: true } }
}

/**
 * The text form of a batch for a bus that carries text, in parts of at most `maxBytes` UTF-8 bytes each. Validates first, so a
 * reserved kind is written only for a control message of the framework.
 */
export function encodeLiveBatch(scopeId: string, messages: readonly LiveMessage[], maxBytes: number): readonly string[] {
  const batch = validateLiveBatch(scopeId, messages)
  if (scopeId === EVERY_SCOPE) throw new ValidationError("Live publish refused: a gap belongs to one process and is not sent. Fix: deliver it to the bus's own listeners.")
  const encoder = new TextEncoder()
  const head = `{"v":1,"s":${JSON.stringify(scopeId)},"m":[`
  const overhead = encoder.encode(head).length + 2
  const parts: string[] = []
  let items: string[] = []
  let size = overhead
  for (const message of batch) {
    const item = JSON.stringify(message.id === undefined ? [message.topic, message.kind] : [message.topic, message.kind, message.id])
    const bytes = encoder.encode(item).length + 1
    if (overhead + bytes > maxBytes) throw new ValidationError(`Live publish refused: one message needs more than the ${maxBytes} bytes the bus can carry. Fix: use a shorter topic or id.`)
    if (size + bytes > maxBytes) { parts.push(`${head}${items.join(",")}]}`); items = []; size = overhead }
    items.push(item)
    size += bytes
  }
  if (items.length > 0) parts.push(`${head}${items.join(",")}]}`)
  return parts
}

/**
 * Reads what `encodeLiveBatch` wrote. Returns undefined for anything else, which a bus drops. The transport is trusted: whoever can
 * write to it can end connections (a revocation) and cause reads, and can do nothing more.
 */
export function decodeLiveBatch(payload: string): { readonly scopeId: string; readonly messages: readonly LiveMessage[] } | undefined {
  try {
    const parsed = JSON.parse(payload) as { v?: unknown; s?: unknown; m?: unknown } | null
    if (!parsed || parsed.v !== 1 || typeof parsed.s !== "string" || !Array.isArray(parsed.m) || parsed.m.length === 0) return undefined
    const scopeId = parsed.s
    const messages = parsed.m.map((item: unknown): LiveMessage => {
      if (!Array.isArray(item) || item.length < 2 || item.length > 3) throw new ValidationError("Live batch refused: a message is malformed.")
      const [topic, kind, id] = item as [string, string, string?]
      if (kind !== REVOKE_KIND) return { topic, kind, ...(item.length === 3 ? { id: id as string } : {}) }
      if (topic === "principal") return revocationMessage({ scopeId, principalId: id as string })
      if (topic === "session") return revocationMessage({ scopeId, sessionId: id as string })
      if (topic === "everyone" && id === undefined) return revocationMessage({ scopeId, everyone: true })
      throw new ValidationError("Live batch refused: a revocation is malformed.")
    })
    return { scopeId, messages: validateLiveBatch(scopeId, messages) }
  } catch {
    return undefined
  }
}
