import { ConfigurationError, NotFoundError, ValidationError } from "@xonava/core/domain"
import { positiveInteger } from "../request"
import { withFileLock, type WriteOptions } from "./atomicWrite"
import { isSecretName, keyIdOf, MAX_SECRET_VALUE_BYTES, MAX_SECRETS_FILE_BYTES, openEntry, parseDocument, sealEntry, serializeDocument, type SecretsDocument, type SecretType, type StoredSecret } from "./format"
import { inspectPrivateFile, readPrivateFile, requireFile, stampOf, type FileRules } from "./guardedFile"
import { keyRing, MASTER_KEY_FORMAT, MAX_MASTER_KEY_BYTES, parseKeyRing, type KeyRing, type MasterKeySource } from "./masterKeys"

export const SECRETS_RULES: FileRules = { what: "secrets file", maxBytes: MAX_SECRETS_FILE_BYTES }
export const KEY_RULES: FileRules = { what: "master key file", maxBytes: MAX_MASTER_KEY_BYTES }

const NO_KEYS = "No master keys were given. Fix: pass masterKeys as { active, keys }, as that JSON from an environment variable, or as { file }."

/** Returns the current key ring. A key file is read again when it changes; other sources are read once, here. */
export function keyLoader(source: MasterKeySource): () => Promise<KeyRing> {
  if (typeof source === "string" && source.trim() !== "") {
    const ring = parseKeyRing(source)
    return () => Promise.resolve(ring)
  }
  if (typeof source !== "object" || source === null) throw new ConfigurationError(NO_KEYS)
  if (!("file" in source)) {
    const ring = keyRing(source)
    return () => Promise.resolve(ring)
  }
  const path = source.file
  if (typeof path !== "string" || path === "") throw new ConfigurationError(NO_KEYS)
  let cached: { readonly stamp: string; readonly ring: KeyRing } | undefined
  return async () => {
    const stats = requireFile(await inspectPrivateFile(path, KEY_RULES), KEY_RULES)
    if (cached?.stamp === stampOf(stats)) return cached.ring
    const read = requireFile(await readPrivateFile(path, KEY_RULES), KEY_RULES)
    cached = { stamp: read.stamp, ring: parseKeyRing(read.text) }
    return cached.ring
  }
}

export interface EncryptedSecretsFileOptions {
  readonly path: string
  readonly masterKeys: MasterKeySource
  /** How long a write waits for another writer. Default 10000. */
  readonly lockTimeoutMs?: number
  readonly now?: () => number
}

export interface SecretListing {
  readonly name: string
  readonly version: string
  readonly createdAt: string
  readonly keyId: string
  readonly type: SecretType
}

export interface SecretWriteOptions { readonly signal?: AbortSignal }

/** Writes a secrets file. No method returns a value. */
export interface EncryptedSecretsFile {
  /** Adds a version; earlier versions stay until `prune`. A string is a text secret, bytes a binary one. */
  set(name: string, value: string | Uint8Array, options?: SecretWriteOptions): Promise<{ readonly name: string; readonly version: string; readonly keyId: string }>
  list(): Promise<readonly SecretListing[]>
  /** Removes old versions, keeping the newest `keep` (default 1) of one secret or of all. */
  prune(options?: SecretWriteOptions & { readonly name?: string; readonly keep?: number; readonly dryRun?: boolean }): Promise<{ readonly removed: readonly { readonly name: string; readonly version: string }[] }>
  /** Seals every version under the active master key, in one write. */
  rekey(options?: SecretWriteOptions): Promise<{ readonly keyId: string; readonly rekeyed: number }>
}

const assertName = (name: unknown): void => {
  if (!isSecretName(name)) throw new ValidationError("A secret name is 1 to 200 letters, digits, dot, dash, underscore or slash, and does not start with dot, dash or slash. Fix: rename the secret.")
}

const listing = (entry: StoredSecret): SecretListing => ({ name: entry.name, version: String(entry.version), createdAt: entry.createdAt, keyId: keyIdOf(entry.sealed), type: entry.type })

export function createEncryptedSecretsFile(options: EncryptedSecretsFileOptions & Pick<WriteOptions, "onStep">): EncryptedSecretsFile {
  if (!options || typeof options.path !== "string" || options.path === "") throw new ConfigurationError("The secrets file needs { path, masterKeys }.")
  const { path, onStep } = options
  const keys = keyLoader(options.masterKeys)
  const lockTimeoutMs = positiveInteger(options.lockTimeoutMs, 10_000, "lockTimeoutMs")
  const now = options.now ?? Date.now

  /** `undefined` when the file does not exist yet. A file that does not authenticate is never written over. */
  const load = async (ring: KeyRing): Promise<SecretsDocument | undefined> => {
    const read = await readPrivateFile(path, SECRETS_RULES)
    return read === undefined ? undefined : parseDocument(ring, read.text)
  }
  const existing = async (ring: KeyRing): Promise<SecretsDocument> => requireFile(await load(ring), SECRETS_RULES)

  function change<T>(signal: AbortSignal | undefined, work: (ring: KeyRing, write: (document: SecretsDocument) => Promise<void>) => Promise<T>): Promise<T> {
    return withFileLock(path, { lockTimeoutMs, signal, onStep }, async (file) => {
      const ring = await keys()
      return work(ring, async (document) => file.replace(await serializeDocument(ring, document)))
    })
  }

  return Object.freeze({
    async set(name: string, value: string | Uint8Array, { signal }: SecretWriteOptions = {}) {
      assertName(name)
      if ((typeof value !== "string" && !(value instanceof Uint8Array)) || value.length === 0) throw new ValidationError("A secret value must be a non-empty string or Uint8Array. Fix: give the value.")
      // A lone surrogate has no UTF-8 form and would come back as another character.
      if (typeof value === "string" && Buffer.from(value, "utf8").toString("utf8") !== value) throw new ValidationError("A text secret must be well-formed Unicode. Fix: store it as bytes.")
      const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : new Uint8Array(value)
      if (bytes.byteLength > MAX_SECRET_VALUE_BYTES) throw new ValidationError(`A secret value is at most ${MAX_SECRET_VALUE_BYTES} bytes. Fix: store large data elsewhere and keep its key here.`)
      const type: SecretType = typeof value === "string" ? "text" : "binary"
      return change(signal, async (ring, write) => {
        const document = await load(ring) ?? { counter: 0, entries: [] }
        const version = 1 + Math.max(0, ...document.entries.filter((entry) => entry.name === name).map((entry) => entry.version))
        const entry = await sealEntry(ring, { name, version, createdAt: new Date(now()).toISOString(), type }, bytes)
        await write({ counter: document.counter + 1, entries: [...document.entries, entry] })
        return { name, version: String(version), keyId: ring.active }
      })
    },

    async list() {
      return (await existing(await keys())).entries.map(listing)
    },

    async prune({ name, keep = 1, dryRun = false, signal }: SecretWriteOptions & { readonly name?: string; readonly keep?: number; readonly dryRun?: boolean } = {}) {
      if (name !== undefined) assertName(name)
      if (!Number.isSafeInteger(keep) || keep < 1) throw new ValidationError("keep must be a positive integer. Fix: the newest version is always kept.")
      const plan = (document: SecretsDocument) => {
        if (name !== undefined && !document.entries.some((entry) => entry.name === name)) throw new NotFoundError("The secrets file holds no secret of that name. Fix: list the names.")
        const newer = (entry: StoredSecret): number => document.entries.filter((other) => other.name === entry.name && other.version > entry.version).length
        const removed = document.entries.filter((entry) => (name === undefined || entry.name === name) && newer(entry) >= keep)
        return { removed, entries: document.entries.filter((entry) => !removed.includes(entry)) }
      }
      const report = (removed: readonly StoredSecret[]) => ({ removed: removed.map((entry) => ({ name: entry.name, version: String(entry.version) })) })
      if (dryRun) return report(plan(await existing(await keys())).removed)
      return change(signal, async (ring, write) => {
        const document = await existing(ring)
        const { removed, entries } = plan(document)
        if (removed.length > 0) await write({ counter: document.counter + 1, entries })
        return report(removed)
      })
    },

    async rekey({ signal }: SecretWriteOptions = {}) {
      return change(signal, async (ring, write) => {
        const document = await existing(ring)
        let rekeyed = 0
        const entries: StoredSecret[] = []
        // Every value must open before anything is written, so a failure leaves the file as it was.
        for (const entry of document.entries) {
          const value = await openEntry(ring, entry)
          if (keyIdOf(entry.sealed) === ring.active) entries.push(entry)
          else { entries.push(await sealEntry(ring, entry, value)); rekeyed++ }
          value.fill(0)
        }
        // Written even with nothing to re-seal: the authentication code may still be under the old key.
        await write({ counter: document.counter + 1, entries })
        return { keyId: ring.active, rekeyed }
      })
    },
  })
}

/**
 * Adds a new random master key to a key file and makes it the active one; creates the file when there is none. The key
 * is written to the file only and is not returned. Readers accept every key in the file.
 */
export async function generateMasterKey(path: string, options: SecretWriteOptions & { readonly lockTimeoutMs?: number } = {}): Promise<{ readonly keyId: string; readonly created: boolean }> {
  if (typeof path !== "string" || path === "") throw new ConfigurationError("A master key needs the path of the key file. Fix: pass it.")
  return withFileLock(path, options, async (file) => {
    const read = await readPrivateFile(path, KEY_RULES)
    const ring = read === undefined ? undefined : parseKeyRing(read.text)
    const keys = Object.fromEntries([...(ring?.keys ?? [])].map(([id, bytes]) => [id, Buffer.from(bytes).toString("base64")]))
    let number = 1
    for (const id of Object.keys(keys)) number = Math.max(number, 1 + Number(/^k(\d{1,9})$/.exec(id)?.[1] ?? 0))
    const keyId = `k${number}`
    keys[keyId] = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")
    await file.replace(`${JSON.stringify({ format: MASTER_KEY_FORMAT, version: 1, active: keyId, keys }, null, 2)}\n`)
    return { keyId, created: ring === undefined }
  })
}
