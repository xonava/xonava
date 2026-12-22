import { createHash, createHmac } from "node:crypto"
import { sql } from "drizzle-orm"
import {
  ConfigurationError, assertVerifiedAbacBundle, policiesForAction,
  type ExecutionScope, type VerifiedAbacPolicyBundle,
} from "@xonava/core/domain"
import type { PgDatabaseLike } from "../pgSession"
import { ROW_SECURITY_COMMANDS, ROW_SECURITY_SCHEMA, policyFingerprint, tableNames, type PgRowSecurityDefinition } from "./definition"
import { BINDING_SQL } from "./functions"
import { CONTEXT_ATTRIBUTES } from "./generate"

/** What one transaction may see: the request's execution scope and the verified bundle of every module it touches. */
export interface PgRowSecurityClaims {
  readonly scope: ExecutionScope
  readonly bundles: readonly VerifiedAbacPolicyBundle[]
}

/** Sets a transaction's row security context. Pass it to `createDrizzlePersistenceProvider({ rowSecurity })`. */
export interface PgRowSecuritySession {
  apply(transaction: PgDatabaseLike): Promise<void>
}

export interface PgRowSecurityStale {
  /** `table:action` whose active policies the generated SQL does not know. Those rows are refused until it is regenerated. */
  readonly keys: readonly string[]
}

const MIN_KEY_BYTES = 32

function keyBytes(key: string | Uint8Array | undefined): Buffer {
  const bytes = key === undefined ? Buffer.alloc(0) : Buffer.from(typeof key === "string" ? Buffer.from(key, "utf8") : key)
  if (bytes.length < MIN_KEY_BYTES) throw new ConfigurationError(`Row security needs a signingKey of at least ${MIN_KEY_BYTES} bytes, so SQL running as the application role cannot forge a context. Fix: generate 32 random bytes, keep them in a secrets provider and pass them as signingKey.`)
  return bytes
}

/** The two HMAC-SHA-256 pads, which is what the database stores (it has sha256() but no xor over bytea). */
export function signingKeyPads(key: string | Uint8Array): { readonly inner: Buffer; readonly outer: Buffer } {
  let bytes = keyBytes(key)
  if (bytes.length > 64) bytes = createHash("sha256").update(bytes).digest()
  const pad = (value: number): Buffer => Buffer.from(Array.from({ length: 64 }, (_, index) => (bytes[index] ?? 0) ^ value))
  return { inner: pad(0x36), outer: pad(0x5c) }
}

const text = (value: unknown, name: string): string | null => {
  if (value === undefined || value === null) return null
  // The application coerces a number or boolean attribute to the same text for a string field.
  if (typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return String(value)
  throw new ConfigurationError(`Row security cannot carry user attribute ${name} of type ${typeof value}. Fix: give the context a string.`)
}

/** The context's JSON. Every bundle must be verified and agree on who the caller is, and on the tenant of the execution scope. */
export function rowSecurityContext(definition: PgRowSecurityDefinition, claims: PgRowSecurityClaims): string {
  const tenant = claims.scope.kind === "tenant" ? claims.scope.tenantId : null
  if (tenant !== null && (typeof tenant !== "string" || tenant === "")) throw new ConfigurationError("Row security needs a tenant id for a tenant scope. Fix: pass the request's execution scope.")
  let attributes: Record<string, string | null> | undefined
  const policies: Record<string, string[]> = {}
  for (const bundle of claims.bundles) {
    try { assertVerifiedAbacBundle(bundle) } catch (error) {
      throw new ConfigurationError("Row security was given an ABAC bundle that is not a verified production bundle, so it set no context. Fix: pass bundles built by createAbacBundle, not copies of them.", error)
    }
    const { userId, roleId, branchId, departmentId, tenantId } = bundle.context
    const own: Record<string, string | null> = {}
    for (const [index, value] of [userId, roleId, branchId, departmentId, tenantId].entries()) own[CONTEXT_ATTRIBUTES[index]!] = text(value, CONTEXT_ATTRIBUTES[index]!)
    if (attributes !== undefined && CONTEXT_ATTRIBUTES.some((name) => attributes![name] !== own[name])) throw new ConfigurationError("Row security was given bundles of different callers. Fix: resolve every bundle from the same request context.")
    attributes = own
    if (own.tenantId !== null && own.tenantId !== tenant) throw new ConfigurationError("Row security was given a bundle of another tenant than the execution scope. Fix: resolve the bundle for the request's tenant.")
    for (const entry of definition.tables) {
      if (entry.catalog.moduleKey !== bundle.moduleKey) continue
      for (const command of ROW_SECURITY_COMMANDS) {
        const action = entry.actions[command]
        if (action === undefined) continue
        policies[`${tableNames(entry.table).key}:${action}`] = policiesForAction(bundle, action).map((policy) => policyFingerprint(entry, policy, bundle.fieldCatalog))
      }
    }
  }
  return JSON.stringify({ t: tenant, u: attributes ?? {}, p: policies })
}

const rows = (result: unknown): Record<string, unknown>[] => (Array.isArray(result) ? result : (result as { rows: Record<string, unknown>[] }).rows) as Record<string, unknown>[]

/** Signs the context for this backend and transaction and sets it with `set_config(..., true)`, which ends with the transaction. */
export async function applyRowSecurityContext(transaction: PgDatabaseLike, context: string, key: Buffer, onStale: (stale: PgRowSecurityStale) => void): Promise<void> {
  const binding = rows(await transaction.execute(sql`SELECT ${sql.raw(BINDING_SQL)} AS binding`))[0]?.binding
  if (typeof binding !== "string") throw new ConfigurationError("Row security could not read the transaction binding, so no context was set. Fix: run it on a PostgreSQL transaction.")
  const mac = createHmac("sha256", key).update(`${binding}\n${context}`).digest("hex")
  const set = rows(await transaction.execute(sql`SELECT set_config('xonava.context', ${context}, true), set_config('xonava.mac', ${mac}, true),
    (SELECT json_agg(DISTINCT e.key) FROM json_each(${context}::json -> 'p') AS e, json_array_elements_text(e.value) AS h(fingerprint)
      WHERE NOT EXISTS (SELECT 1 FROM ${sql.raw(ROW_SECURITY_SCHEMA)}.known_policy k WHERE k.policy_key = e.key AND k.fingerprint = h.fingerprint)) AS stale`))[0]
  const stale = set?.stale
  if (Array.isArray(stale) && stale.length > 0) onStale({ keys: (stale as string[]).slice().sort() })
}

export { keyBytes as assertSigningKey }
