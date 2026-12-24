import { CancelledError, ConfigurationError, PersistenceError, TimeoutError, UnavailableError } from "../domain/errors"
import { canonicalJsonString } from "../serialization/canonicalJson"
import { deriveCipherKey, fromBase64Url, importDerivationKey, importMacKey, KEY_BYTES, mac, NONCE_BYTES, open, seal, toBase64Url, utf8 } from "./crypto"
import type { FieldKey, FieldKeyPurpose, FieldKeySource } from "./keys"

/** What a value is bound to. A value copied to another entity, field, tenant or record does not decrypt. */
export interface FieldContext {
  readonly entity: string
  readonly field: string
  readonly tenantId: string | null
  readonly recordId: string
}

/** A framework-stored document (an idempotent response, a temporal state) sealed under a tenant's key. */
export interface DocumentContext {
  readonly kind: string
  readonly tenantId: string | null
  readonly id: string
}

export const FIELD_ENVELOPE_PREFIX = "xenc1."
export const DOCUMENT_ENVELOPE_PREFIX = "xdoc1."
export const BLIND_INDEX_PREFIX = "xbi1."

/**
 * One unit of work (a page of rows, a command batch). Each key is looked up and imported at most once in it, so a page of
 * fifty rows of one tenant makes one key lookup, not fifty.
 */
export interface FieldEncryptionSession {
  encrypt(context: FieldContext, plaintext: string): Promise<string>
  decrypt(context: FieldContext, envelope: string): Promise<string>
  sealDocument(context: DocumentContext, plaintext: string): Promise<string>
  openDocument(context: DocumentContext, envelope: string): Promise<string>
  /** The blind index under the current index key: the value a write stores. */
  blindIndex(context: Omit<FieldContext, "recordId">, value: string, options?: { readonly unique?: boolean }): Promise<string>
  /** The blind index under the current and every still-accepted previous index key: what a lookup matches. */
  blindIndexCandidates(context: Omit<FieldContext, "recordId">, value: string): Promise<readonly string[]>
  /** Whether an envelope or blind index was made with the current key. */
  isCurrent(tenantId: string | null, stored: string): Promise<boolean>
  /** A keyed hash (64 hex characters) under the index key, for a digest that would otherwise let a stored value be guessed. */
  fingerprint(tenantId: string | null, value: string): Promise<string>
}

export interface FieldEncryption {
  /** `refresh` reads the current key from the store instead of a cache, for the re-encryption job. */
  session(options?: { readonly refresh?: boolean }): FieldEncryptionSession
}

interface Imported { readonly id: string; readonly key: CryptoKey }

function keyFailure(error: unknown, message: string): Error {
  // A store that cannot be reached says nothing about the key: the caller retries. Everything else is a failure to read.
  if (error instanceof UnavailableError || error instanceof TimeoutError || error instanceof CancelledError || error instanceof ConfigurationError) return error
  return new PersistenceError(message)
}

const malformed = (): never => { throw new PersistenceError("A stored encrypted value is not a valid envelope") }

function parse(envelope: string, prefix: string, parts: number): { keyId: string; bytes: Uint8Array<ArrayBuffer>[] } {
  if (typeof envelope !== "string" || !envelope.startsWith(prefix)) return malformed()
  const segments = envelope.slice(prefix.length).split(".")
  if (segments.length !== parts) return malformed()
  const bytes = segments.map((segment) => fromBase64Url(segment) ?? malformed())
  if (bytes[0]!.length === 0) return malformed()
  return { keyId: new TextDecoder().decode(bytes[0]), bytes: bytes.slice(1) }
}

export function createFieldEncryption(options: { readonly keys: FieldKeySource }): FieldEncryption {
  const keys = options?.keys
  if (!keys || typeof keys.currentKey !== "function" || typeof keys.keyById !== "function") throw new ConfigurationError("Field encryption needs a key source. Fix: pass keys, for example createSecretFieldKeys({ secrets, reference }).")

  function session(request: { readonly refresh?: boolean } = {}): FieldEncryptionSession {
    const memo = new Map<string, Promise<Imported>>()
    let previous: Map<string | null, Promise<readonly string[]>> | undefined

    const load = (purpose: FieldKeyPurpose, tenantId: string | null, keyId?: string): Promise<Imported> => {
      const memoKey = canonicalJsonString([purpose, tenantId, keyId ?? null])
      let pending = memo.get(memoKey)
      if (pending === undefined) {
        pending = (async () => {
          let found: FieldKey
          try {
            found = keyId === undefined ? await keys.currentKey({ tenantId, purpose }, request.refresh ? { refresh: true } : undefined) : await keys.keyById({ tenantId, purpose }, keyId)
          } catch (error) {
            throw keyFailure(error, keyId === undefined ? `The current ${purpose} key of this tenant is not available` : `The ${purpose} key a stored value names is unknown or has been destroyed`)
          }
          if (typeof found?.id !== "string" || found.id === "" || !(found.material instanceof Uint8Array) || found.material.byteLength !== KEY_BYTES) throw new ConfigurationError(`A field key source returned no ${KEY_BYTES}-byte key with an id. Fix: return { id, material }.`)
          // The material is the source's own, which may hand out the same bytes again: it is copied, never overwritten.
          return { id: found.id, key: purpose === "encryption" ? await importDerivationKey(found.material) : await importMacKey(found.material) }
        })()
        memo.set(memoKey, pending)
      }
      return pending
    }

    // The derivation context is also the additional data: every entity field of every record has its own AES key.
    const sealWith = async (prefix: string, tenantId: string | null, context: readonly unknown[], plaintext: string): Promise<string> => {
      const current = await load("encryption", tenantId)
      const info = utf8(canonicalJsonString([prefix, ...context]))
      const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))
      const keyId = utf8(current.id)
      const sealed = await seal(await deriveCipherKey(current.key, info), nonce, utf8(plaintext), utf8(canonicalJsonString([prefix, ...context, current.id])))
      return `${prefix}${toBase64Url(keyId)}.${toBase64Url(nonce)}.${toBase64Url(sealed)}`
    }
    const openWith = async (prefix: string, tenantId: string | null, context: readonly unknown[], envelope: string): Promise<string> => {
      const { keyId, bytes: [nonce, ciphertext] } = parse(envelope, prefix, 3)
      if (nonce!.length !== NONCE_BYTES) return malformed()
      const stored = await load("encryption", tenantId, keyId)
      const info = utf8(canonicalJsonString([prefix, ...context]))
      try {
        const plain = await open(await deriveCipherKey(stored.key, info), nonce!, ciphertext!, utf8(canonicalJsonString([prefix, ...context, keyId])))
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plain)
      } catch {
        throw new PersistenceError("A stored encrypted value does not authenticate: the key is wrong, or the value was changed or moved from another entity, field, tenant or record")
      }
    }
    const fieldContext = (context: FieldContext): readonly unknown[] => [context.entity, context.field, context.tenantId, context.recordId]
    const indexWith = async (imported: Imported, context: Omit<FieldContext, "recordId">, value: string): Promise<string> =>
      `${BLIND_INDEX_PREFIX}${toBase64Url(utf8(imported.id))}.${toBase64Url(await mac(imported.key, utf8(canonicalJsonString([BLIND_INDEX_PREFIX, context.entity, context.field, context.tenantId, value]))))}`
    const previousIds = (tenantId: string | null): Promise<readonly string[]> => {
      previous ??= new Map()
      let ids = previous.get(tenantId)
      if (ids === undefined) {
        ids = Promise.resolve(keys.previousIndexKeyIds?.(tenantId) ?? [])
        previous.set(tenantId, ids)
      }
      return ids
    }

    return Object.freeze({
      encrypt: (context: FieldContext, plaintext: string) => sealWith(FIELD_ENVELOPE_PREFIX, context.tenantId, fieldContext(context), plaintext),
      decrypt: (context: FieldContext, envelope: string) => openWith(FIELD_ENVELOPE_PREFIX, context.tenantId, fieldContext(context), envelope),
      sealDocument: (context: DocumentContext, plaintext: string) => sealWith(DOCUMENT_ENVELOPE_PREFIX, context.tenantId, [context.kind, context.tenantId, context.id], plaintext),
      openDocument: (context: DocumentContext, envelope: string) => openWith(DOCUMENT_ENVELOPE_PREFIX, context.tenantId, [context.kind, context.tenantId, context.id], envelope),
      async blindIndex(context: Omit<FieldContext, "recordId">, value: string, write?: { readonly unique?: boolean }) {
        // Two keys give one value two indexes, so a unique constraint would not see the duplicate.
        if (write?.unique && (await previousIds(context.tenantId)).length > 0) throw new ConfigurationError(`Field "${context.field}" of ${context.entity} has a unique blind index, whose key cannot be rotated while writes continue. Fix: stop writes, rotate the index key, run the re-encryption job, and list no previous index key.`)
        return indexWith(await load("index", context.tenantId), context, value)
      },
      async blindIndexCandidates(context: Omit<FieldContext, "recordId">, value: string) {
        const current = await load("index", context.tenantId)
        const older = (await previousIds(context.tenantId)).filter((id) => id !== current.id)
        return Promise.all([current, ...await Promise.all(older.map((id) => load("index", context.tenantId, id)))].map((key) => indexWith(key, context, value)))
      },
      async isCurrent(tenantId: string | null, stored: string) {
        const purpose: FieldKeyPurpose = stored.startsWith(BLIND_INDEX_PREFIX) ? "index" : "encryption"
        const prefix = purpose === "index" ? BLIND_INDEX_PREFIX : stored.startsWith(DOCUMENT_ENVELOPE_PREFIX) ? DOCUMENT_ENVELOPE_PREFIX : FIELD_ENVELOPE_PREFIX
        return parse(stored, prefix, purpose === "index" ? 2 : 3).keyId === (await load(purpose, tenantId)).id
      },
      async fingerprint(tenantId: string | null, value: string) {
        const current = await load("index", tenantId)
        const digest = await mac(current.key, utf8(canonicalJsonString(["xfp1", tenantId, value])))
        return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")
      },
    })
  }

  return Object.freeze({ session })
}
