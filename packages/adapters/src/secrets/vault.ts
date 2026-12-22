import { ConfigurationError, NotFoundError, UnavailableError, ValidationError } from "@xonava/core/domain"
import type { SecretProvider, SecretValue } from "@xonava/core/secrets"
import { bounded, createSecretHttp, credential, field, headerValue, secretEndpoint, splitKey, type SecretHttpOptions } from "./http"
import { assertLive, assertReference, decodeBase64, positiveInteger, providerName, type SecretEncoding } from "./request"
import { createSecretValue } from "./secretValue"

export interface VaultSecretProviderOptions extends SecretHttpOptions {
  /** `https://vault.example.com:8200`. A path prefix is kept. */
  readonly address: string
  /** The Vault token, or a function that returns the current one (read on every request, so renewal is picked up). */
  readonly token: string | ((options: { readonly signal: AbortSignal }) => string | Promise<string>)
  /** KV version 2 mount. Default `secret`. */
  readonly mount?: string
  /** Vault Enterprise / HCP namespace. */
  readonly namespace?: string
  /** The field read when a key has no `#field`. Default `value`. */
  readonly defaultField?: string
  /** How a key's stored text becomes the secret. Default text. Binary secrets are stored base64-encoded. */
  readonly encoding?: (key: string) => SecretEncoding
  /** The `provider` of the references this provider answers. Default `vault`. */
  readonly name?: string
}

/** `a/b` → `a/b` with each segment encoded. Empty and dot segments would let a key leave its mount. */
function encodePath(path: string): string | undefined {
  const segments = path.split("/")
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return undefined
  try { return segments.map(encodeURIComponent).join("/") } catch { return undefined }
}

/**
 * HashiCorp Vault KV version 2 over its HTTP API. A reference's key is `path` or `path#field` under the mount; its
 * version is the KV version number.
 */
export function createVaultSecretProvider(options: VaultSecretProviderOptions): SecretProvider {
  if (!options || (typeof options.token !== "string" && typeof options.token !== "function")) throw new ConfigurationError("The Vault secret provider needs { address, token }.")
  const address = secretEndpoint(options.address, options, "Vault")
  const base = `${address.origin}${address.pathname.replace(/\/+$/, "")}/v1`
  const mount = encodePath(options.mount ?? "secret")
  if (mount === undefined) throw new ConfigurationError("The Vault mount is not a valid path. Fix: pass the mount name, for example \"secret\".")
  const name = providerName(options.name, "vault")
  const namespace = options.namespace === undefined ? undefined : headerValue(options.namespace, "Vault namespace")
  const defaultField = options.defaultField ?? "value"
  const http = createSecretHttp(options)
  const timeoutMs = positiveInteger(options.timeoutMs, 5_000, "timeoutMs")
  const now = options.now ?? Date.now
  const { token, encoding } = options

  return Object.freeze({
    async resolve(reference: Parameters<SecretProvider["resolve"]>[0], resolveOptions: Parameters<SecretProvider["resolve"]>[1] = {}): Promise<SecretValue> {
      assertReference(reference, name)
      assertLive(resolveOptions, now())
      const parts = splitKey(reference.key)
      const path = parts && encodePath(parts.name)
      if (!parts || path === undefined) throw new ValidationError("A Vault secret key is `path` or `path#field`, with no empty, `.` or `..` path segment.")
      if (reference.version !== undefined && !/^[1-9]\d{0,15}$/.test(reference.version)) throw new ValidationError("A Vault secret version is a positive integer.")
      const current = await bounded(resolveOptions, timeoutMs, now, async (signal) => headerValue(await credential(token, signal), "Vault token"))
      const { status, body } = await http.send(
        `${base}/${mount}/data/${path}${reference.version === undefined ? "" : `?version=${reference.version}`}`,
        { method: "GET", headers: { "x-vault-token": current, "x-vault-request": "true", ...(namespace !== undefined ? { "x-vault-namespace": namespace } : {}) } },
        resolveOptions,
      )
      const missing = (): NotFoundError => new NotFoundError("The secret was not found in Vault: the path, field or version is absent, deleted or destroyed.")
      if (status === 404) throw missing()
      if (status === 401 || status === 403) throw new ConfigurationError("Vault refused the token. Fix: check that it is current and its policy grants read on the secret's data path.")
      if (status === 429 || status >= 500) throw new UnavailableError("Vault is unavailable, sealed or rate limiting")
      if (status !== 200) throw new ConfigurationError("Vault refused the request. Fix: check the address, the mount (KV version 2) and the namespace.")
      const envelope = field(body, "data")
      const data = field(envelope, "data")
      const version = field(field(envelope, "metadata"), "version")
      if (data === null) throw missing()
      if (typeof data !== "object" || typeof version !== "number" || !Number.isSafeInteger(version)) throw new UnavailableError("Vault's response is not a KV version 2 secret")
      if (reference.version !== undefined && reference.version !== String(version)) throw new UnavailableError("Vault answered with another version than the one asked for")
      const value = field(data, parts.member ?? defaultField)
      if (value === undefined) throw missing()
      if (typeof value !== "string") throw new ConfigurationError("The Vault secret field does not hold a string. Fix: store the value as a string.")
      return createSecretValue({ value: encoding?.(reference.key) === "base64" ? decodeBase64(value) : value, version: String(version) })
    },
  })
}
