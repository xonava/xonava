import { ConfigurationError, NotFoundError } from "@xonava/core/domain"
import type { SecretProvider, SecretValue } from "@xonava/core/secrets"
import { assertLive, assertReference, decodeBase64, providerName, type SecretEncoding } from "./request"
import { createSecretValue } from "./secretValue"

/** A string is the variable name of a text secret. */
export type EnvSecretEntry =
  | string
  | { readonly variable: string; readonly encoding?: SecretEncoding }
  | {
      /** The version a reference without one resolves to. */
      readonly current: string
      /** Version → variable name. */
      readonly versions: Readonly<Record<string, string>>
      readonly encoding?: SecretEncoding
    }

export interface EnvSecretProviderOptions {
  /** Where variables are read from: `process.env` on Node, the `env` argument of a Worker. */
  readonly source: object
  /** Secret key → variable. Only these keys resolve; nothing else in `source` is reachable. */
  readonly keys: Readonly<Record<string, EnvSecretEntry>>
  /** The `provider` of the references this provider answers. Default `env`. */
  readonly name?: string
  readonly now?: () => number
}

interface Entry { readonly current: string | undefined; readonly variables: ReadonlyMap<string | undefined, string>; readonly encoding: SecretEncoding }

function parseEntry(entry: EnvSecretEntry): Entry | undefined {
  const value: unknown = typeof entry === "string" ? { variable: entry } : entry
  if (typeof value !== "object" || value === null) return undefined
  const { variable, current, versions, encoding = "text" } = value as { variable?: unknown; current?: unknown; versions?: unknown; encoding?: unknown }
  if (encoding !== "text" && encoding !== "base64") return undefined
  const named = (name: unknown): name is string => typeof name === "string" && name !== ""
  if (versions === undefined) return named(variable) && current === undefined ? { current: undefined, variables: new Map([[undefined, variable]]), encoding } : undefined
  if (variable !== undefined || typeof versions !== "object" || versions === null || !named(current) || !Object.hasOwn(versions, current)) return undefined
  const pairs = Object.entries(versions as Record<string, unknown>)
  if (!pairs.every(([version, name]) => version.trim() !== "" && named(name))) return undefined
  return { current, variables: new Map(pairs as [string, string][]), encoding }
}

/**
 * Secrets from environment variables or Worker secret bindings. The source is read on every resolve. The list of keys is
 * copied at construction, so it cannot be widened afterwards.
 */
export function createEnvSecretProvider(options: EnvSecretProviderOptions): SecretProvider {
  if (!options || typeof options.source !== "object" || options.source === null) throw new ConfigurationError("The environment secret provider needs a source. Fix: pass process.env, or the Worker's env.")
  if (typeof options.keys !== "object" || options.keys === null) throw new ConfigurationError("The environment secret provider needs the keys it may expose. Fix: pass keys: { \"<key>\": \"<VARIABLE>\" }.")
  const name = providerName(options.name, "env")
  const now = options.now ?? Date.now
  const source = options.source as Readonly<Record<string, unknown>>
  const entries = new Map<string, Entry>()
  for (const [key, declared] of Object.entries(options.keys)) {
    const entry = parseEntry(declared)
    if (entry === undefined) throw new ConfigurationError(`The environment secret "${key}" is declared wrongly. Fix: use a variable name, { variable, encoding }, or { current, versions, encoding } where current is one of versions.`)
    entries.set(key, entry)
  }
  return Object.freeze({
    async resolve(reference: Parameters<SecretProvider["resolve"]>[0], resolveOptions?: Parameters<SecretProvider["resolve"]>[1]): Promise<SecretValue> {
      assertReference(reference, name)
      assertLive(resolveOptions, now())
      const missing = (): NotFoundError => new NotFoundError("The secret was not found in the environment. Fix: list the key in the provider's keys and set its variable.")
      const entry = entries.get(reference.key)
      if (entry === undefined) throw missing()
      const version = reference.version ?? entry.current
      const variable = entry.variables.get(version)
      if (variable === undefined) throw missing()
      const raw = source[variable]
      if (raw === undefined || raw === "") throw missing()
      // A Worker's env also holds bindings (KV, D1); they are not secrets.
      if (typeof raw !== "string") throw new ConfigurationError("The variable of an environment secret does not hold text. Fix: point the key at a string variable.")
      return createSecretValue({ value: entry.encoding === "base64" ? decodeBase64(raw) : raw, ...(version !== undefined ? { version } : {}) })
    },
  })
}
