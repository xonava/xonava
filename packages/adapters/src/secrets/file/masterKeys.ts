import { ConfigurationError } from "@xonava/core/domain"
import type { FieldKey, FieldKeySource } from "@xonava/core/encryption"
import { decodeBase64 } from "../request"

export const MASTER_KEY_FORMAT = "xonava-master-keys"
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/
export const MAX_MASTER_KEY_BYTES = 64 * 1024

/**
 * The master keys of a secrets file: key id to 32 random bytes in standard base64. `active` names the key new writes use;
 * readers use whichever key the file names. The same shape, as JSON, is the key file and the environment variable.
 */
export interface MasterKeys {
  readonly active: string
  readonly keys: Readonly<Record<string, string>>
}

/** The keys as an object, their JSON text (an environment variable), or a key file that is read again when it changes. */
export type MasterKeySource = MasterKeys | string | { readonly file: string }

export interface KeyRing {
  readonly active: string
  /** Key id → 32 bytes. */
  readonly keys: ReadonlyMap<string, Uint8Array>
}

const invalid = (): ConfigurationError =>
  new ConfigurationError("The master keys are not valid. Fix: give { active, keys: { <id>: <32 random bytes in base64> } } with active naming one of the keys, for example the file that `xonava secrets generate-key` writes.")

/** Checks and copies the keys. Nothing of the input is repeated in an error. */
export function keyRing(value: unknown): KeyRing {
  if (typeof value !== "object" || value === null) throw invalid()
  const { format, version, active, keys } = value as { format?: unknown; version?: unknown; active?: unknown; keys?: unknown }
  if (format !== undefined && format !== MASTER_KEY_FORMAT) throw invalid()
  if (version !== undefined && version !== 1) throw new ConfigurationError("The master key file has a format version this release does not know. Fix: upgrade @xonava/adapters.")
  if (typeof active !== "string" || typeof keys !== "object" || keys === null || Array.isArray(keys) || !Object.hasOwn(keys, active)) throw invalid()
  const ring = new Map<string, Uint8Array>()
  for (const [id, text] of Object.entries(keys as Record<string, unknown>)) {
    if (!KEY_ID.test(id) || typeof text !== "string") throw invalid()
    let bytes: Uint8Array
    try { bytes = decodeBase64(text) } catch { throw invalid() }
    if (bytes.byteLength !== 32) throw invalid()
    ring.set(id, bytes)
  }
  return { active, keys: ring }
}

export function parseKeyRing(text: string): KeyRing {
  let value: unknown
  // The parse error is dropped: it can quote the text, which is key material.
  try { value = JSON.parse(text) } catch { throw invalid() }
  return keyRing(value)
}

/**
 * A core field key source over the ring, so the file uses the document envelope and keyed hash of field encryption
 * instead of a format of its own. `current` is the key that seals and authenticates.
 */
export function ringKeySource(ring: KeyRing, current: string): FieldKeySource {
  const key = async (purpose: "encryption" | "index", id: string): Promise<FieldKey> => {
    const material = ring.keys.get(id)
    if (material === undefined) throw unknownKey()
    if (purpose === "encryption") return { id, material }
    // The key of the file's authentication code is derived, so it is never the key the values are sealed under.
    const imported = await crypto.subtle.importKey("raw", new Uint8Array(material), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
    return { id, material: new Uint8Array(await crypto.subtle.sign("HMAC", imported, new TextEncoder().encode("xonava-secrets-file/mac"))) }
  }
  return {
    currentKey: (scope) => key(scope.purpose, current),
    keyById: (scope, id) => key(scope.purpose, id),
  }
}

export const unknownKey = (): ConfigurationError =>
  new ConfigurationError("The secrets file names a master key that was not given, so it cannot be read. Fix: add that key to the master keys; keep an old key until `xonava secrets rekey` has run and every process has the new one.")
