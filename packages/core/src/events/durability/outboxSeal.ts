import { ConfigurationError } from "../../domain/errors"
import { encodeExecutionScopeId } from "../../domain/executionScope"
import { canonicalJsonString } from "../../serialization/canonicalJson"
import { hmacSha256Hex } from "../../serialization/hmac"
import type { EventEnvelope } from "../eventEnvelope"
import { computePruneMarkerMac, type AuditKeyring, type AuditPruneMarker } from "./auditChain"
import type { OutboxRecord } from "./outbox"
import type { OutboxDeliveryKey } from "./outboxStore"

const DEFAULT_PAGE_SIZE = 100

/**
 * Sealed outbox rows (0.12, docs/spec/audit-chain.md, "Outbox rows"). The sink seals the identity and content of an event with the
 * audit keyring; the delivery runner verifies the seal before it publishes. Deleting an unpublished row is not detected.
 */

/** The marker-table scope of the outbox activation record. It cannot collide with a chain scope. */
export const OUTBOX_ACTIVATION_SCOPE = "@outbox-activation"

/** What a seal covers: everything a consumer acts on. Not the producer identity or the trace context, which the relay supplies. */
export interface OutboxSealFacts {
  readonly messageId: string
  readonly eventType: string
  readonly payloadVersion: number
  readonly scopeId: string
  /** RFC 3339 UTC with milliseconds. */
  readonly occurredAt: string
  /** The authority provenance (it holds the correlation and causation ids); null for an internal record. */
  readonly provenance: unknown
  readonly payload: unknown
}

/**
 * `mac` carries its form: `s1:` sealed at write or adopted at activation, `e1:` re-sealed after a governance erasure. `a1:` and
 * `b1:` are the same two for a row adopted from a table that never stored the provenance, which they therefore do not cover.
 */
export interface OutboxSeal { readonly mac: string; readonly kid: string }

export type OutboxSealFailure = "OUTBOX_SEAL_MISSING" | "OUTBOX_SEAL_INVALID" | "OUTBOX_SEAL_KEY_UNKNOWN"

type SealForm = "s1" | "e1" | "a1" | "b1"
const SEAL_FORMS: ReadonlySet<string> = new Set<SealForm>(["s1", "e1", "a1", "b1"])
const coversProvenance = (form: SealForm): boolean => form === "s1" || form === "e1"
const textEncoder = new TextEncoder()
const stored = (value: unknown): unknown => (value === undefined || value === null ? null : (JSON.parse(JSON.stringify(value)) as unknown))

function outboxMac(key: Uint8Array, keyId: string, form: SealForm, facts: OutboxSealFacts): string {
  return `${form}:${hmacSha256Hex(key, textEncoder.encode(canonicalJsonString(["xonava.outbox.seal.v1", form, keyId, facts.messageId, facts.eventType, facts.payloadVersion, facts.scopeId, facts.occurredAt, coversProvenance(form) ? stored(facts.provenance) : null, stored(facts.payload)])))}`
}

export interface OutboxSealer {
  seal(record: OutboxRecord): Promise<OutboxSeal>
  /**
   * Seals what is already stored (activation adopts it), or with `erased` the emptied form a governance erasure leaves.
   * `withoutProvenance` is only for a stored row whose table never held it.
   */
  sealFacts(facts: OutboxSealFacts, options?: { readonly erased?: boolean; readonly withoutProvenance?: boolean }): Promise<OutboxSeal>
}

export function createOutboxSealer(keyring: AuditKeyring): OutboxSealer {
  const sealFacts: OutboxSealer["sealFacts"] = async (facts, options) => {
    const kid = keyring.activeKeyId
    const key = await keyring.key(kid)
    if (!key) throw new ConfigurationError("The active outbox seal key is not available. Fix: check the audit keyring configuration.")
    const erased = options?.erased === true
    const form: SealForm = options?.withoutProvenance === true ? (erased ? "b1" : "a1") : (erased ? "e1" : "s1")
    return Object.freeze({ mac: outboxMac(key, kid, form, facts), kid })
  }
  return Object.freeze({
    sealFacts,
    seal: (record: OutboxRecord) => sealFacts({ messageId: record.id, eventType: record.type, payloadVersion: record.version, scopeId: record.scopeId, occurredAt: record.occurredAt.toISOString(), provenance: record.provenance ?? null, payload: record.payload }),
  })
}

export async function checkOutboxSeal(keyring: AuditKeyring, facts: OutboxSealFacts, seal: OutboxSeal): Promise<"valid" | "invalid" | "unknown-key"> {
  const form = typeof seal.mac === "string" ? seal.mac.slice(0, 3) : ""
  if (form[2] !== ":" || !SEAL_FORMS.has(form.slice(0, 2)) || typeof seal.kid !== "string") return "invalid"
  const key = await keyring.key(seal.kid)
  if (!key) return "unknown-key"
  return seal.mac === outboxMac(key, seal.kid, form.slice(0, 2) as SealForm, facts) ? "valid" : "invalid"
}

export interface OutboxSealVerifier {
  /** Why the envelope stored under `key` must not be published, or undefined when it may. */
  check(envelope: EventEnvelope, key: OutboxDeliveryKey): Promise<OutboxSealFailure | undefined>
}

export interface OutboxSealVerifierOptions {
  readonly keyring: AuditKeyring
  /**
   * Refuse every unsealed envelope, whatever the database says. Set it once activation is done: the database writer cannot edit
   * deployment configuration, but could delete the activation record.
   */
  readonly required?: boolean
  /** Reads the activation record; unsealed envelopes are publishable until it exists. */
  readonly activation?: () => Promise<AuditPruneMarker | undefined>
}

export function createOutboxSealVerifier(options: OutboxSealVerifierOptions): OutboxSealVerifier {
  const { keyring, activation } = options
  if (options.required !== true && activation === undefined) throw new ConfigurationError("An outbox seal verifier needs required: true or an activation reader, or it would publish every unsealed message. Fix: pass one of them.")
  let activated = options.required === true
  const isActivated = async (): Promise<boolean> => {
    if (activated) return true
    const marker = await activation!()
    // Any record there counts, also one that fails its hash: it was written, then altered. Failing closed refuses, never publishes.
    if (marker !== undefined) activated = true
    return activated
  }
  return Object.freeze({
    async check(envelope: EventEnvelope, key: OutboxDeliveryKey): Promise<OutboxSealFailure | undefined> {
      if (envelope.messageId !== key.messageId || envelope.scopeId !== key.scopeId) return "OUTBOX_SEAL_INVALID"
      const seal = envelope.seal
      if (seal === undefined) return (await isActivated()) ? "OUTBOX_SEAL_MISSING" : undefined
      // The fields the seal covers through the provenance must still agree with it, or an edit beside the seal would pass.
      if (envelope.correlationId !== envelope.provenance?.correlationId || envelope.causationId !== envelope.provenance.causationId || encodeExecutionScopeId(envelope.scope) !== envelope.scopeId) return "OUTBOX_SEAL_INVALID"
      const verdict = await checkOutboxSeal(keyring, { messageId: envelope.messageId, eventType: envelope.eventType, payloadVersion: envelope.payloadVersion, scopeId: envelope.scopeId, occurredAt: envelope.occurredAt, provenance: envelope.provenance, payload: envelope.payload }, seal)
      return verdict === "valid" ? undefined : verdict === "unknown-key" ? "OUTBOX_SEAL_KEY_UNKNOWN" : "OUTBOX_SEAL_INVALID"
    },
  })
}

/** The activation side of the sealed outbox: rows and deliveries written before sealing, and the signed record. */
export interface OutboxActivationStore {
  activation(): Promise<AuditPruneMarker | undefined>
  writeActivation(marker: AuditPruneMarker): Promise<void>
  /** Seals up to `limit` unsealed outbox rows; returns how many it sealed, 0 when none is left. */
  adoptRows(sealer: OutboxSealer, limit: number): Promise<number>
}

/** A delivery store that can seal the envelopes it already holds. The shipped stores have it. */
export interface OutboxDeliveryAdoption {
  adoptSeals(sealer: OutboxSealer, pageSize: number): Promise<number>
}

/**
 * Turns the refusal of unsealed messages on, once. It first adopts what exists: unsealed outbox rows and unpublished deliveries get
 * a seal like new ones, so nothing is judged by a date. Then it writes the signed activation record. Run it when every writer and
 * every relay has the sealer.
 */
export async function activateOutboxSealing(store: OutboxActivationStore, keyring: AuditKeyring, options: { readonly delivery?: OutboxDeliveryAdoption; readonly pageSize?: number; readonly now?: () => number } = {}): Promise<{ readonly rows: number; readonly deliveries: number; readonly at: number }> {
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200) throw new ConfigurationError("Outbox activation pageSize must be an integer from 1 to 200.")
  if (await store.activation()) throw new ConfigurationError("Outbox sealing is already activated. Fix: nothing to do; activation is written once.")
  const sealer = createOutboxSealer(keyring)
  let rows = 0
  for (let adopted = 1; adopted > 0; rows += adopted) adopted = await store.adoptRows(sealer, pageSize)
  const deliveries = options.delivery ? await options.delivery.adoptSeals(sealer, pageSize) : 0
  const kid = keyring.activeKeyId
  const key = (await keyring.key(kid))!
  const at = (options.now ?? Date.now)()
  const marker = { scope: OUTBOX_ACTIVATION_SCOPE, throughSeq: 0, throughMac: "outbox", at, kid }
  await store.writeActivation(Object.freeze({ ...marker, mac: computePruneMarkerMac(key, kid, marker) }))
  return Object.freeze({ rows, deliveries, at })
}
