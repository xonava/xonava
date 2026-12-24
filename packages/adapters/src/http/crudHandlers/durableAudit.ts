import { ConfigurationError } from "@xonava/core/domain"
import type { OperationDefinition } from "@xonava/core/operation"
import { supportsInteractiveTransactions, type PersistenceProvider } from "@xonava/core/persistence"

/**
 * Internal. A generated write declares an atomic-batch fallback for providers without interactive transactions, but a batch
 * cannot stage a durable audit, so core refuses a definition that carries both. The provider is only known per request, so
 * the write handler asks for the definition that fits it.
 */
const byProvider = new WeakMap<object, (persistence: PersistenceProvider) => object>()

export function registerDurableAudit<TInput, TResult>(
  definition: OperationDefinition<TInput, TResult>,
  entityName: string,
  fallbackAuditGuarantee: "best-effort" | undefined,
): void {
  const audit = definition.audit
  if (audit?.auditGuarantee !== "durable") return
  byProvider.set(definition, (persistence) => {
    const { atomicBatch: _batch, ...interactive } = definition as OperationDefinition<TInput, TResult> & { atomicBatch?: unknown }
    if (supportsInteractiveTransactions(persistence)) return interactive
    // The declared fallback of an optional audit: the batch commits and the entry is written afterwards.
    if (fallbackAuditGuarantee === "best-effort" && audit.required === false) return { ...definition, audit: { ...audit, auditGuarantee: "best-effort" } }
    throw new ConfigurationError(
      `Entity "${entityName}" configures a durable audit guarantee, but its persistence provider has no interactive transactions (D1), so the audit message could not be staged in the write's transaction. Fix: use the "atomic" audit guarantee on this provider.`,
    )
  })
}

export function definitionForProvider<TInput, TResult>(definition: OperationDefinition<TInput, TResult>, persistence: PersistenceProvider): OperationDefinition<TInput, TResult> {
  return (byProvider.get(definition)?.(persistence) ?? definition) as OperationDefinition<TInput, TResult>
}
