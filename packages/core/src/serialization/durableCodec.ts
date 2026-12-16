import { ConfigurationError, ValidationError } from "../domain/errors.js"
import { CanonicalJsonError, canonicalJsonString } from "./canonicalJson.js"

/**
 * What the encoded form preserves of the domain value. A codec declares only what it can prove; a comparison is allowed
 * on a field only when its property is declared (see `docs/spec/serialization-and-formats.md`).
 *
 * - `equality`: two domain values are equal if and only if their encoded forms are equal. Required for `eq`, `neq` and `in`.
 * - `order`: the stored encoded values sort, in the database, exactly as the domain values do. Required for `gt`, `lt`,
 *   `gte`, `lte`, `between`, sorting and cursor pagination. Order implies equality, so `order: true` requires `equality: true`.
 *
 * Absent means nothing is preserved: the field can be stored, read and returned, never compared or sorted.
 */
export interface DurableCodecPreservation {
  readonly equality?: boolean
  readonly order?: boolean
}

export interface DurableCodec<TValue = unknown, TEncoded = unknown> {
  readonly key: string
  encode(value: TValue): TEncoded
  decode(value: TEncoded): TValue
  /** What the encoded form preserves. Absent: nothing, so predicates, sorts and cursors on the field are refused. */
  readonly preserves?: DurableCodecPreservation
  /**
   * The JSON Schema of the encoded form, which is also the wire form of the field in HTTP bodies, OpenAPI and the typed client.
   * Required for a field to appear in an OpenAPI document.
   */
  readonly encodedSchema?: Readonly<Record<string, unknown>>
}

export type DurableCodecRegistry = Readonly<Record<string, DurableCodec>>
export interface DurableValueEnvelope { readonly codec: string; readonly value: unknown }

/** Refuses a codec whose declaration contradicts itself: a non-boolean flag, or order without equality. */
export function assertDurableCodecDeclaration(codec: DurableCodec, key: string): void {
  const preserves = codec.preserves as unknown
  if (preserves !== undefined) {
    if (typeof preserves !== "object" || preserves === null || Array.isArray(preserves)) throw new ConfigurationError(`Durable codec '${key}' declares a preserves value that is not an object. Fix: declare preserves as { equality?: boolean, order?: boolean }.`)
    const record = preserves as Record<string, unknown>
    for (const name of Object.keys(record)) {
      if (name !== "equality" && name !== "order") throw new ConfigurationError(`Durable codec '${key}' declares unknown preserved property '${name}'. Fix: use only equality and order.`)
      if (typeof record[name] !== "boolean") throw new ConfigurationError(`Durable codec '${key}' preserved property '${name}' must be a boolean`)
    }
    if (record.order === true && record.equality !== true) throw new ConfigurationError(`Durable codec '${key}' declares preserved order without preserved equality, which cannot hold. Fix: declare equality: true as well, or remove order.`)
  }
  const schema = codec.encodedSchema as unknown
  if (schema !== undefined && (typeof schema !== "object" || schema === null || Array.isArray(schema))) throw new ConfigurationError(`Durable codec '${key}' declares an encodedSchema that is not an object. Fix: declare a JSON schema object, or remove it.`)
}

export function resolveDurableCodec(registry: DurableCodecRegistry, key: string): DurableCodec {
  const codec = typeof key === "string" && Object.hasOwn(registry, key) ? registry[key] : undefined
  if (!codec || typeof codec.encode !== "function" || typeof codec.decode !== "function") throw new ConfigurationError(`Durable codec '${String(key)}' is not registered, so the field cannot be encoded. Fix: add the codec to the durableCodecs registry under that key.`)
  return codec
}

function canonicalOrUndefined(value: unknown): string | undefined {
  try { return canonicalJsonString(value) } catch (error) {
    if (error instanceof CanonicalJsonError) return undefined
    throw error
  }
}

/**
 * Proves a value survives encode → decode unchanged. JSON-representable values
 * are compared directly in canonical form, so a lossy codec is rejected. Values
 * with no canonical JSON form (Date, bigint, ...) are the reason codecs exist;
 * they are compared in the encoded domain instead: re-encoding the decoded
 * value must reproduce the same canonical durable encoding.
 */
export function assertDurableRoundTrip(codec: DurableCodec, value: unknown): void {
  let encoded: unknown
  let decoded: unknown
  try { encoded = codec.encode(value) } catch { throw new ValidationError(`durable codec '${codec.key}' could not encode the value`) }
  try { decoded = codec.decode(encoded) } catch { throw new ValidationError(`durable codec '${codec.key}' could not decode its encoded value`) }
  const original = canonicalOrUndefined(value)
  const restored = canonicalOrUndefined(decoded)
  if (original !== undefined || restored !== undefined) {
    if (original !== restored) throw new ValidationError(`durable codec '${codec.key}' did not round-trip the value`)
    return
  }
  let reencoded: unknown
  try { reencoded = codec.encode(decoded) } catch { throw new ValidationError(`durable codec '${codec.key}' could not re-encode its decoded value`) }
  const durable = canonicalOrUndefined(encoded)
  if (durable === undefined) throw new ValidationError(`durable codec '${codec.key}' must encode to canonical JSON`)
  if (canonicalOrUndefined(reencoded) !== durable) throw new ValidationError(`durable codec '${codec.key}' did not round-trip the value`)
}

export function encodeDurableValue(registry: DurableCodecRegistry, codecKey: string, value: unknown): DurableValueEnvelope {
  const codec = resolveDurableCodec(registry, codecKey)
  const encoded = codec.encode(value)
  return Object.freeze({ codec: codecKey, value: encoded })
}

export function decodeDurableValue(registry: DurableCodecRegistry, envelope: DurableValueEnvelope): unknown {
  return resolveDurableCodec(registry, envelope.codec).decode(envelope.value)
}
