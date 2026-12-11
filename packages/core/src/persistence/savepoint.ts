import { PersistenceError, type PersistenceFailureClassification } from "../domain/errors"
import type { IoContext } from "../operation/deadline"
import type { InteractiveTransactionProvider, PersistenceProvider } from "./provider"

/** Options of one savepoint. `io` is the run's signal and deadline; an expired or aborted `io` never opens the savepoint. */
export interface SavepointOptions {
  readonly io?: IoContext
}

/**
 * A provider, inside an open transaction, that can run a unit of work in a savepoint.
 *
 * Contract (normative, see docs/spec/transactions-and-occ.md):
 * - `runInSavepoint` opens a savepoint on the transaction's own connection and hands `work` a provider whose repositories and stores
 *   run on that same connection, inside the savepoint.
 * - When `work` resolves, the savepoint is released and its writes join the enclosing transaction. If the release fails, the
 *   savepoint is rolled back and the release error is thrown: a step is never reported as successful while its writes are lost.
 * - When `work` rejects, everything done since the savepoint is rolled back, the savepoint is released, the transaction stays
 *   usable and `work`'s own error is rethrown unchanged.
 * - When the rollback itself fails, the transaction cannot be proven usable: the provider throws the error returned by
 *   `savepointRollbackFailure`, which core treats as fatal for the operation.
 * - Only a provider that is inside a transaction offers it. The root provider has no `runInSavepoint`.
 */
export interface SavepointProvider extends InteractiveTransactionProvider {
  runInSavepoint<TResult>(work: (scoped: PersistenceProvider) => Promise<TResult>, options?: SavepointOptions): Promise<TResult>
}

/**
 * True when the provider declares `execution["transaction.savepoint"]` as proven AND implements `runInSavepoint`. A declaration
 * without the method, or the method without the declaration, is not a savepoint provider: fail closed.
 */
export function supportsSavepoints(provider: PersistenceProvider): provider is SavepointProvider {
  return provider.capabilities.execution?.["transaction.savepoint"]?.status === "proven" &&
    typeof (provider as Partial<SavepointProvider>).runInSavepoint === "function"
}

// Module-private: only `savepointRollbackFailure` adds to it, and only `isSavepointRollbackFailure` reads it.
const rollbackFailures = new WeakSet<object>()

/**
 * The error an adapter throws from `runInSavepoint` when `ROLLBACK TO SAVEPOINT` (or the release after it) failed, so the
 * transaction is in an unknown state. It is a `PersistenceError` carrying the cause's `classification`, so a whole-operation
 * retry policy still sees a deadlock or serialization failure that destroyed the transaction. A plain error of the same shape is
 * not accepted by core (only errors made here are registered).
 */
export function savepointRollbackFailure(cause: unknown, classification: PersistenceFailureClassification = "unknown"): PersistenceError {
  const error = new PersistenceError("The savepoint could not be rolled back; the operation's transaction can no longer be used", undefined, classification)
  if (cause !== undefined) Object.defineProperty(error, "cause", { value: cause, enumerable: false, writable: false, configurable: false })
  rollbackFailures.add(error)
  return error
}

/** True only for an error returned by `savepointRollbackFailure`. */
export function isSavepointRollbackFailure(value: unknown): value is PersistenceError {
  return typeof value === "object" && value !== null && rollbackFailures.has(value)
}

/**
 * True when the provider declares `execution["transaction.savepoint"]` as proven and offers interactive transactions. It is what
 * an operation that opts in to savepoints checks before any I/O; the provider handed to the transaction callback must then also
 * implement `runInSavepoint` (`supportsSavepoints`). A declaration is not proof: certification
 * (`assertCertifiedOperations`) is what verifies it.
 */
export function declaresSavepoints(provider: PersistenceProvider): boolean {
  return provider.capabilities.interactiveTransactions === true && provider.capabilities.execution?.["transaction.savepoint"]?.status === "proven"
}
