import { ConfigurationError, UnavailableError } from "@xonava/core/domain"
import { createFieldEncryption, DOCUMENT_ENVELOPE_PREFIX } from "@xonava/core/encryption"
import { ringKeySource, unknownKey, type KeyRing } from "./masterKeys"

export const SECRETS_FILE_FORMAT = "xonava-secrets"
export const MAX_SECRETS_FILE_BYTES = 4 * 1024 * 1024
export const MAX_SECRET_VALUE_BYTES = 64 * 1024

export type SecretType = "text" | "binary"

export interface StoredSecret {
  readonly name: string
  readonly version: number
  readonly createdAt: string
  readonly type: SecretType
  /** A core document envelope: key id, nonce and ciphertext. */
  readonly sealed: string
}

export interface SecretsDocument {
  /** Rises with every write. */
  readonly counter: number
  readonly entries: readonly StoredSecret[]
}

const NAME = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/
export const isSecretName = (name: unknown): name is string => typeof name === "string" && NAME.test(name)

const damaged = (): UnavailableError =>
  new UnavailableError("The secrets file is damaged or was changed without the master key, so nothing in it is used. Fix: restore the file from a copy you trust.")

const boundFields = (entry: StoredSecret): readonly unknown[] => [entry.name, entry.version, entry.type, entry.createdAt]
/** What a sealed value is bound to: file format version (the kind), name, version, type and date; core adds the key id. */
const contextOf = (entry: StoredSecret) => ({ kind: `${SECRETS_FILE_FORMAT}/1`, tenantId: null, id: JSON.stringify(boundFields(entry)) })

/** The key id an envelope names. */
export function keyIdOf(sealed: string): string {
  if (!sealed.startsWith(DOCUMENT_ENVELOPE_PREFIX)) throw damaged()
  return Buffer.from(sealed.slice(DOCUMENT_ENVELOPE_PREFIX.length).split(".")[0]!, "base64url").toString("utf8")
}

/** Seals one value under the active key. */
export async function sealEntry(ring: KeyRing, entry: Omit<StoredSecret, "sealed">, value: Uint8Array): Promise<StoredSecret> {
  const session = createFieldEncryption({ keys: ringKeySource(ring, ring.active) }).session()
  const unsealed = { ...entry, sealed: "" }
  // Base64, so that any bytes, a byte order mark included, come back exactly as they were given.
  return { ...entry, sealed: await session.sealDocument(contextOf(unsealed), Buffer.from(value).toString("base64")) }
}

export async function openEntry(ring: KeyRing, entry: StoredSecret): Promise<Uint8Array> {
  const keyId = keyIdOf(entry.sealed)
  if (!ring.keys.has(keyId)) throw unknownKey()
  try {
    const plain = await createFieldEncryption({ keys: ringKeySource(ring, keyId) }).session().openDocument(contextOf(entry), entry.sealed)
    return new Uint8Array(Buffer.from(plain, "base64"))
  } catch {
    throw damaged()
  }
}

/** The authentication code of the header and the whole entry list, under `keyId`. */
function authenticate(ring: KeyRing, keyId: string, document: SecretsDocument): Promise<string> {
  const text = JSON.stringify([SECRETS_FILE_FORMAT, 1, document.counter, keyId, document.entries.map((entry) => [...boundFields(entry), entry.sealed])])
  return createFieldEncryption({ keys: ringKeySource(ring, keyId) }).session().fingerprint(null, text)
}

export async function serializeDocument(ring: KeyRing, document: SecretsDocument): Promise<string> {
  const mac = await authenticate(ring, ring.active, document)
  const text = `${JSON.stringify({ format: SECRETS_FILE_FORMAT, version: 1, counter: document.counter, macKeyId: ring.active, entries: document.entries, mac }, null, 2)}\n`
  if (Buffer.byteLength(text) > MAX_SECRETS_FILE_BYTES) throw new ConfigurationError(`The secrets file would be larger than ${MAX_SECRETS_FILE_BYTES} bytes, so it was not written. Fix: prune old versions, or use more than one file.`)
  return text
}

const hasExactly = (value: unknown, names: readonly string[]): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name))
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1

function isStoredSecret(value: unknown): value is StoredSecret {
  if (!hasExactly(value, ["name", "version", "createdAt", "type", "sealed"])) return false
  return isSecretName(value.name) && positive(value.version) && typeof value.createdAt === "string" && (value.type === "text" || value.type === "binary") && typeof value.sealed === "string"
}

/** Parses and authenticates a whole file. Nothing of the file is repeated in an error. */
export async function parseDocument(ring: KeyRing, text: string): Promise<SecretsDocument> {
  let value: unknown
  try { value = JSON.parse(text) } catch { throw damaged() }
  const header = value as { format?: unknown; version?: unknown } | null
  if (header?.format !== SECRETS_FILE_FORMAT) throw damaged()
  if (header.version !== 1) throw new ConfigurationError("The secrets file has a format version this release does not know. Fix: upgrade @xonava/adapters to the release that wrote it.")
  if (!hasExactly(value, ["format", "version", "counter", "macKeyId", "entries", "mac"])) throw damaged()
  const { counter, macKeyId, entries, mac } = value
  if (!positive(counter) || typeof macKeyId !== "string" || typeof mac !== "string" || !Array.isArray(entries) || !entries.every(isStoredSecret)) throw damaged()
  if (!ring.keys.has(macKeyId)) throw unknownKey()
  const document: SecretsDocument = { counter, entries }
  // Comparing the codes needs no constant time: nobody can send guesses to a local file and watch.
  if (mac !== await authenticate(ring, macKeyId, document)) throw damaged()
  if (new Set(entries.map((entry) => `${entry.name}\n${entry.version}`)).size !== entries.length) throw new ConfigurationError("The secrets file holds the same name and version twice. Fix: restore the file from a copy you trust.")
  return document
}
