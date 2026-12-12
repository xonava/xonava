import { isTenantScopedPersistenceProvider, type EntityDescriptor, type PersistenceProvider, type TransactionOptions } from "../persistence/provider"
import { registerTenantScopedProvider } from "../persistence/tenantScopeBrand"
import { registerDerivedPersistenceProvider } from "../persistence/persistenceRoot"
import { assertIoActive, type IoContext } from "./deadline"
import { createReadThroughView, guardedCall, guardIo, mergeIoContext, type IoGuardBinding } from "./ioGuard"
import { ATOMIC_BATCH_IO, REPOSITORY_IO } from "./ioPorts"

const guardedBy = new WeakMap<object, IoContext>()

/**
 * Applies the pre-I/O guard to a persistence provider: every repository method it hands out, and `runInTransaction`
 * (which also guards the provider handed to the transaction callback), fails before the I/O when `binding.io` or the
 * per-call `io` is aborted or past its deadline, and passes the merged `io` down. The atomic-batch execution methods
 * (`executeAtomicBatch`, `executeSemanticAtomicBatch`) are guarded the same way, by `ATOMIC_BATCH_IO`.
 */
export function guardPersistenceIo<T extends PersistenceProvider>(persistence: T, binding: IoGuardBinding): T {
  const bound = binding.io
  if (bound === undefined) return persistence
  // Already guarded for this very signal and deadline: guarding again would only repeat the check.
  const existing = guardedBy.get(persistence)
  if (existing !== undefined && existing.signal === bound.signal && existing.deadline === bound.deadline) return persistence
  const repositories = new WeakMap<object, unknown>()
  const read = (property: string | symbol): unknown => {
    // A savepoint is opened by `operation.savepoint(...)`, which drops the step's effects with its writes. A guarded view is what
    // user code sees, so it never offers the provider's own `runInSavepoint`: calling it would roll writes back and keep effects.
    if (property === "runInSavepoint") return undefined
    const value: unknown = Reflect.get(persistence, property, persistence)
    if (typeof value !== "function") return value
    if (property === "repository") {
      return <U>(entity: EntityDescriptor<U>): unknown => {
        const repository = (value as (entity: EntityDescriptor<U>) => object).call(persistence, entity)
        let guarded = repositories.get(repository)
        if (guarded === undefined) {
          guarded = guardIo(repository, REPOSITORY_IO as never, binding)
          repositories.set(repository, guarded)
        }
        return guarded
      }
    }
    if (property === "executeAtomicBatch" || property === "executeSemanticAtomicBatch") {
      return guardedCall(persistence, value as (...args: unknown[]) => unknown, ATOMIC_BATCH_IO[property], binding)
    }
    if (property === "runInTransaction") {
      return (work: (scoped: PersistenceProvider) => Promise<unknown>, options?: TransactionOptions): Promise<unknown> => {
        const io = mergeIoContext(binding.io, options?.io)
        try {
          assertIoActive(io, binding.clock)
        } catch (error) {
          return Promise.reject(error)
        }
        return (value as (work: unknown, options?: TransactionOptions) => Promise<unknown>).call(
          persistence,
          (scoped: PersistenceProvider) => work(guardPersistenceIo(scoped, binding)),
          io === undefined ? options : { ...options, io },
        )
      }
    }
    return (...args: unknown[]): unknown => Reflect.apply(value, persistence, args)
  }
  const guarded = createReadThroughView(persistence, read)
  if (isTenantScopedPersistenceProvider(persistence)) registerTenantScopedProvider(guarded)
  registerDerivedPersistenceProvider(guarded, persistence)
  guardedBy.set(guarded, bound)
  return guarded
}
