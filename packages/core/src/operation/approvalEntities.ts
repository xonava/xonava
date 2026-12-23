import { ForbiddenError } from "../domain/errors"
import { registerDerivedPersistenceProvider } from "../persistence/persistenceRoot"
import { isTenantScopedPersistenceProvider, supportsInteractiveTransactions, type EntityDescriptor, type PersistenceProvider, type TransactionOptions } from "../persistence/provider"
import { registerTenantScopedProvider } from "../persistence/tenantScopeBrand"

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

/** Refuses every write to a protected entity through this provider, in and out of its transactions. */
export function createApprovalGuardedPersistenceProvider(provider: PersistenceProvider): PersistenceProvider {
  const guarded: PersistenceProvider = {
    dialect: provider.dialect,
    capabilities: provider.capabilities,
    ...(isTenantScopedPersistenceProvider(provider) ? { tenantId: provider.tenantId, scope: provider.scope } : {}),
    repository: <T, TId>(entity: EntityDescriptor<T>) => {
      const repository = provider.repository<T, TId>(entity as never)
      if (!isApprovalProtectedEntity(entity)) return repository
      const methods = repository as unknown as Record<string, unknown>
      const view: Record<string, unknown> = {}
      for (const name of ["findById", "findOneWhere", "findMany", "countUpTo"]) {
        const method = methods[name]
        if (typeof method === "function") view[name] = method.bind(repository)
      }
      for (const name of WRITE_METHODS) if (typeof methods[name] === "function") view[name] = () => refuseApprovalWrite(entity.name)
      return Object.freeze(view) as unknown as typeof repository
    },
    ...(supportsInteractiveTransactions(provider) ? {
      runInTransaction: <TResult>(work: (scoped: PersistenceProvider) => Promise<TResult>, options?: TransactionOptions) =>
        provider.runInTransaction(scoped => work(createApprovalGuardedPersistenceProvider(scoped)), options),
    } : {}),
  }
  if (isTenantScopedPersistenceProvider(provider)) registerTenantScopedProvider(guarded)
  registerDerivedPersistenceProvider(guarded, provider)
  return Object.freeze(guarded)
}
