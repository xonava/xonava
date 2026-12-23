import { ForbiddenError } from "../domain/errors"
import type { AtomicBatchCommand } from "../persistence/atomicBatchCommands"
import { registerDerivedPersistenceProvider } from "../persistence/persistenceRoot"
import { isTenantScopedPersistenceProvider, type EntityDescriptor, type PersistenceProvider, type TransactionOptions } from "../persistence/provider"
import { registerTenantScopedProvider } from "../persistence/tenantScopeBrand"
import { createReadThroughView } from "./ioGuard"

/**
 * Entities whose rows only an approved operation (or, for the framework's own approval records, the approval service) may
 * write. Matched by namespace and name, which is how adapters resolve a table, so a hand-built descriptor or batch entity
 * reference cannot leave the flag out. Filled when definitions are made, never emptied.
 */
const protectedEntities = new Set<string>()
let declaredByApplication = false
const WRITE_METHODS = ["insert", "bulkInsert", "update", "updateOneWhere", "updateOneWhereReturning", "updateManyWhere", "delete", "deleteWhere"] as const

const keyOf = (entity: { readonly name: string; readonly namespace?: string | undefined }): string => `${entity.namespace ?? ""}:${entity.name}`

export function protectApprovalEntity(entity: { readonly name: string; readonly namespace?: string | undefined }, owner: "application" | "framework" = "application"): void {
  protectedEntities.add(keyOf(entity))
  if (owner === "application") declaredByApplication = true
}

export function hasApprovalProtectedEntities(): boolean {
  return protectedEntities.size > 0
}

/** Whether the application declared any: only then can an opaque batch command, which cannot be inspected, not be trusted. */
export function hasApplicationApprovalEntities(): boolean {
  return declaredByApplication
}

export function isApprovalProtectedEntity(entity: { readonly name: string; readonly namespace?: string | undefined }): boolean {
  return protectedEntities.has(keyOf(entity))
}

export function refuseApprovalWrite(entity: string): never {
  throw new ForbiddenError(`Writing ${entity} requires approval, and this run holds none. Fix: declare approval on the operation that writes it, and apply an approved proposal.`)
}

/**
 * Refuses every write to a protected entity through this provider, in and out of its transactions. Everything else on the
 * provider passes through unchanged: with any protected entity in the process, every operation reads through this view.
 */
export function createApprovalGuardedPersistenceProvider(provider: PersistenceProvider): PersistenceProvider {
  const read = (property: string | symbol): unknown => {
    // A savepoint would hand out the provider's own repositories.
    if (property === "runInSavepoint") return undefined
    const value: unknown = Reflect.get(provider, property, provider)
    if (typeof value !== "function") return value
    const call = (...args: unknown[]): unknown => Reflect.apply(value, provider, args)
    if (property === "repository") return (entity: EntityDescriptor<unknown>): unknown => guardRepository(entity, call(entity) as object)
    if (property === "runInTransaction") {
      return (work: (scoped: PersistenceProvider) => Promise<unknown>, options?: TransactionOptions) =>
        call((scoped: PersistenceProvider) => work(createApprovalGuardedPersistenceProvider(scoped)), options)
    }
    if (property === "executeSemanticAtomicBatch") {
      return (items: readonly AtomicBatchCommand[], io?: unknown): unknown => {
        for (const item of items) if (item.kind === "insert" || item.kind === "update" || item.kind === "delete") {
          if (isApprovalProtectedEntity(item.entity)) refuseApprovalWrite(item.entity.name)
        }
        return call(items, io)
      }
    }
    if (property === "executeAtomicBatch") {
      // An opaque command cannot be inspected for the entity it writes.
      return (...args: unknown[]): unknown => (declaredByApplication ? refuseApprovalWrite("an opaque batch command") : call(...args))
    }
    return call
  }
  const guarded = createReadThroughView(provider, read)
  if (isTenantScopedPersistenceProvider(provider)) registerTenantScopedProvider(guarded)
  registerDerivedPersistenceProvider(guarded, provider)
  return guarded
}

function guardRepository(entity: EntityDescriptor<unknown>, repository: object): object {
  if (!isApprovalProtectedEntity(entity)) return repository
  const methods = repository as Record<string, unknown>
  const view: Record<string, unknown> = {}
  for (const name of ["findById", "findOneWhere", "findMany", "countUpTo"]) {
    const method = methods[name]
    if (typeof method === "function") view[name] = method.bind(repository)
  }
  for (const name of WRITE_METHODS) if (typeof methods[name] === "function") view[name] = () => refuseApprovalWrite(entity.name)
  return Object.freeze(view)
}
