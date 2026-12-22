import { ConfigurationError } from "../domain/errors"
import type { SecretProvider, SecretReference, SecretValue } from "../secrets/secrets"
import { fromBase64Url, KEY_BYTES } from "./crypto"

/** `encryption` keys seal values; `index` keys compute blind indexes and are different secrets. */
export type FieldKeyPurpose = "encryption" | "index"
export interface FieldKeyScope {
  /** `null` for data that belongs to no tenant. */
  readonly tenantId: string | null
  readonly purpose: FieldKeyPurpose
}
/** 32 bytes of key material and the id stored beside every value it protects. The id is not secret. */
export interface FieldKey { readonly id: string; readonly material: Uint8Array }

export interface FieldKeySource {
  /** The key new writes use. `refresh` asks for the newest one even when a cached one is still fresh. */
  currentKey(scope: FieldKeyScope, options?: { readonly refresh?: boolean }): Promise<FieldKey>
  /** The key a stored value names. Fails when it is unknown or has been destroyed. */
  keyById(scope: FieldKeyScope, keyId: string): Promise<FieldKey>
  /** While an index key is being rotated: the older index key ids lookups must still match. */
  previousIndexKeyIds?(tenantId: string | null): Promise<readonly string[]> | readonly string[]
}

export interface SecretFieldKeysOptions {
  /** A versioned secret provider. Wrap it in `createCachingSecretProvider`, or every page reads the store. */
  readonly secrets: SecretProvider & { refresh?(reference: SecretReference): Promise<SecretValue> }
  /**
   * The secret of a tenant's key. Each tenant and purpose needs its own secret, and the reference must carry `version` when it
   * is given: that is how a value written under an older key is read.
   */
  reference(scope: FieldKeyScope, version?: string): SecretReference
  previousIndexKeyIds?(tenantId: string | null): Promise<readonly string[]> | readonly string[]
}

/** The key material of a secret: 32 bytes, or their base64 or base64url text. */
function materialOf(value: string | Uint8Array): Uint8Array {
  const bytes = typeof value === "string" ? fromBase64Url(value.trim().replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")) : new Uint8Array(value)
  if (bytes === undefined || bytes.byteLength !== KEY_BYTES) throw new ConfigurationError(`A field encryption key must be ${KEY_BYTES} random bytes, or their base64 text. Fix: store a new key made with crypto.getRandomValues.`)
  return bytes
}

/**
 * Field keys from a secret provider: the key id is the secret's version, so putting a new version in the store rotates the
 * key, and destroying the secret makes the tenant's data unreadable.
 */
export function createSecretFieldKeys(options: SecretFieldKeysOptions): FieldKeySource {
  const { secrets } = options
  if (!secrets || typeof secrets.resolve !== "function" || typeof options.reference !== "function") throw new ConfigurationError("Field keys need a secret provider and a reference function. Fix: pass { secrets, reference }.")
  const read = async (reference: SecretReference, refresh: boolean): Promise<FieldKey> => {
    const secret = await (refresh && secrets.refresh ? secrets.refresh(reference) : secrets.resolve(reference))
    try {
      if (secret.version === undefined) throw new ConfigurationError(`Secret provider "${reference.provider}" reports no version, so a stored value could not name its key. Fix: use a provider with secret versions (for example Vault KV version 2 or AWS Secrets Manager).`)
      return Object.freeze({ id: secret.version, material: materialOf(secret.value) })
    } finally {
      secret.dispose?.()
    }
  }
  return Object.freeze({
    currentKey: (scope: FieldKeyScope, request?: { readonly refresh?: boolean }) => read(options.reference(scope), request?.refresh === true),
    async keyById(scope: FieldKeyScope, keyId: string) {
      const key = await read(options.reference(scope, keyId), false)
      // A provider that ignores the requested version would hand back another key.
      if (key.id !== keyId) throw new ConfigurationError("The secret provider did not return the requested key version. Fix: make reference() pass the version on to the secret reference.")
      return key
    },
    ...(options.previousIndexKeyIds ? { previousIndexKeyIds: options.previousIndexKeyIds } : {}),
  })
}
