import { ConfigurationError, FrameworkCoreError, NotFoundError, UnavailableError, ValidationError } from "@xonava/core/domain"
import type { SecretProvider, SecretValue } from "@xonava/core/secrets"
import { bounded } from "../http"
import { assertLive, assertReference, positiveInteger, providerName } from "../request"
import { createSecretValue } from "../secretValue"
import { isSecretName, openEntry, parseDocument, type SecretsDocument } from "./format"
import { inspectPrivateFile, readPrivateFile, requireFile, stampOf } from "./guardedFile"
import type { KeyRing, MasterKeySource } from "./masterKeys"
import { keyLoader, SECRETS_RULES } from "./secretsFile"

export interface EncryptedFileSecretProviderOptions {
  /** The secrets file that `xonava secrets set` writes. */
  readonly path: string
  readonly masterKeys: MasterKeySource
  /** The `provider` of the references this provider answers. Default `file`. */
  readonly name?: string
  /** Limit for one resolve. Default 5000. */
  readonly timeoutMs?: number
  readonly now?: () => number
}

/**
 * Secrets from an encrypted local file. A reference's key is the secret name; its version is a positive integer. The
 * file is checked on every resolve and read again when it changes. Values are decrypted per request and not kept. A file
 * that cannot be read or does not authenticate answers nothing, not even what an earlier read saw: wrap the provider in
 * `createCachingSecretProvider` with `staleIfUnavailableMs` to ride that out, as with a vault outage.
 */
export function createEncryptedFileSecretProvider(options: EncryptedFileSecretProviderOptions): SecretProvider {
  if (!options || typeof options.path !== "string" || options.path === "") throw new ConfigurationError("The encrypted file secret provider needs { path, masterKeys }.")
  const { path } = options
  const keys = keyLoader(options.masterKeys)
  const name = providerName(options.name, "file")
  const timeoutMs = positiveInteger(options.timeoutMs, 5_000, "timeoutMs")
  const now = options.now ?? Date.now
  let snapshot: { readonly stamp: string; readonly ring: KeyRing; readonly document: SecretsDocument } | undefined

  async function current(): Promise<{ readonly ring: KeyRing; readonly document: SecretsDocument }> {
    const ring = await keys()
    const stats = requireFile(await inspectPrivateFile(path, SECRETS_RULES), SECRETS_RULES)
    if (snapshot?.stamp === stampOf(stats) && snapshot.ring === ring) return snapshot
    const read = requireFile(await readPrivateFile(path, SECRETS_RULES), SECRETS_RULES)
    snapshot = { stamp: read.stamp, ring, document: await parseDocument(ring, read.text) }
    return snapshot
  }

  return Object.freeze({
    async resolve(reference: Parameters<SecretProvider["resolve"]>[0], resolveOptions: Parameters<SecretProvider["resolve"]>[1] = {}): Promise<SecretValue> {
      assertReference(reference, name)
      assertLive(resolveOptions, now())
      if (!isSecretName(reference.key)) throw new ValidationError("A secret file key is a secret name: letters, digits, dot, dash, underscore or slash.")
      if (reference.version !== undefined && !/^[1-9]\d{0,15}$/.test(reference.version)) throw new ValidationError("A secret file version is a positive integer.")
      return bounded(resolveOptions, timeoutMs, now, async () => {
        try {
          const { ring, document } = await current()
          const versions = document.entries.filter((entry) => entry.name === reference.key)
          const entry = reference.version === undefined
            ? versions.sort((left, right) => right.version - left.version)[0]
            : versions.find((candidate) => String(candidate.version) === reference.version)
          if (entry === undefined) throw new NotFoundError("The secret was not found in the secrets file: the name or version is absent or pruned. Fix: set it with `xonava secrets set`.")
          const bytes = await openEntry(ring, entry)
          try {
            return createSecretValue({ value: entry.type === "binary" ? bytes : new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes), version: String(entry.version) })
          } finally {
            bytes.fill(0)
          }
        } catch (error) {
          throw error instanceof FrameworkCoreError ? error : new UnavailableError("The secrets file could not be read")
        }
      })
    },
  })
}
