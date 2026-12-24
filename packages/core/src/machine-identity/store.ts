/*
 * Where service accounts and keys live. Writes are semantic atomic-batch commands, which every framework provider (in
 * memory, PostgreSQL, MySQL, D1) runs all-or-nothing with the operation's audit record; reads use the provider's repository.
 */
import type { PredicateNode } from "../domain/predicate"
import type { AtomicBatchCommand, SemanticAtomicBatchProvider } from "../persistence/atomicBatchCommands"
import type { EntityDescriptor, ReadRepository } from "../persistence/provider"

export interface ServiceAccountRow {
  id: string
  /** The encoded execution scope (tenant or platform) the account belongs to. */
  scopeId: string
  name: string
  status: "active" | "disabled"
  owner: string
  attributes: Record<string, unknown>
  createdBy: string
  createdAt: Date
  updatedAt: Date
  revision: number
}

export interface ApiKeyRow {
  /** The public key id. */
  id: string
  scopeId: string
  accountId: string
  secretHash: string
  lastFour: string
  scopes: string[]
  createdBy: string
  createdAt: Date
  expiresAt: Date | null
  revokedAt: Date | null
  revokedBy: string | null
  lastUsedAt: Date | null
  successorKeyId: string | null
  revision: number
}

/** A claim makes a name or an idempotency key unique on every backend: its id is derived from what must be unique. */
export interface ClaimRow {
  id: string
  fingerprint: string
  targetId: string
}

const text = { type: "string" } as const
const instant = { type: "datetime" } as const
const optionalInstant = { type: "datetime", nullable: true } as const
const optionalText = { type: "string", nullable: true } as const

export const SERVICE_ACCOUNT_ENTITY: EntityDescriptor<ServiceAccountRow> = {
  name: "xonavaServiceAccount",
  primaryKey: "id",
  fields: { id: text, scopeId: text, name: text, status: text, owner: text, attributes: { type: "json" }, createdBy: text, createdAt: instant, updatedAt: instant, revision: { type: "integer" } },
}

export const API_KEY_ENTITY: EntityDescriptor<ApiKeyRow> = {
  name: "xonavaApiKey",
  primaryKey: "id",
  fields: {
    id: text, scopeId: text, accountId: text, secretHash: text, lastFour: text, scopes: { type: "json" }, createdBy: text, createdAt: instant,
    expiresAt: optionalInstant, revokedAt: optionalInstant, revokedBy: optionalText, lastUsedAt: optionalInstant, successorKeyId: optionalText, revision: { type: "integer" },
  },
}

export const MACHINE_IDENTITY_CLAIM_ENTITY: EntityDescriptor<ClaimRow> = {
  name: "xonavaMachineClaim",
  primaryKey: "id",
  fields: { id: text, fingerprint: text, targetId: text },
}

export interface MachineIdentityStore {
  /** An unscoped provider with semantic atomic batches: authentication has no tenant yet, and the module filters by scope itself. */
  readonly provider: SemanticAtomicBatchProvider
  /** Rows matching `filter`, ordered by id, at most `limit`. */
  find<T>(entity: EntityDescriptor<T>, filter: PredicateNode, limit: number): Promise<readonly T[]>
}

/** The store over a Drizzle provider whose registry holds the three machine-identity entities. */
export function createMachineIdentityStore(provider: SemanticAtomicBatchProvider): MachineIdentityStore {
  return {
    provider,
    async find<T>(entity: EntityDescriptor<T>, filter: PredicateNode, limit: number): Promise<readonly T[]> {
      const repository = provider.repository(entity as never) as unknown as ReadRepository<T>
      const result = await repository.findMany({ filter, sort: [{ field: "id", direction: "asc" }], pagination: { kind: "offset", page: 1, pageSize: limit } })
      return result.rows
    },
  }
}

export function runCommands(store: MachineIdentityStore, commands: readonly AtomicBatchCommand[]): Promise<unknown> {
  return store.provider.executeSemanticAtomicBatch(commands)
}
