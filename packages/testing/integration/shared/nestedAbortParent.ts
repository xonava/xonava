import { expect } from "vitest"
import { BusinessRuleError, encodeExecutionScopeId } from "@xonava/core/domain"
import { runOperation, type StandardMutationOperationDefinition } from "@xonava/core/operation"
import { allow, nestedItemEntity, nestedOperations, scope, type NestedDurableEffectsHarness } from "./nestedDurableEffects.js"

type Chain = StandardMutationOperationDefinition<Record<string, never>, string>

/** A three-level chain in which every level writes a row, audit and outbox record, and the deepest level fails. */
function failingChain(prefix: string, catchAt: "none" | "l1" | "l2"): Chain {
  const definitions: Record<string, Chain> = {}
  const level = (name: string, childName: string | undefined): Chain => ({
    key: `nested-${name}`, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" },
    audit: { action: `nested.${name}.create`, resourceType: "nestedItem", auditGuarantee: "atomic", resolveResourceId: () => `${prefix}-${name}` },
    execute: async ({ operation }) => {
      const id = `${prefix}-${name}`
      await operation.persistence.repository(nestedItemEntity).insert({ id, name })
      operation.addDurableEffect({ name: `${name}-created`, outbox: { kind: "internal", type: `nested.${name}.created`, version: 1, tenantId: null, scope, scopeId: encodeExecutionScopeId(scope), aggregateType: "nestedItem", aggregateId: id, payload: { id }, idempotencyKey: `nested-${id}` } })
      if (childName === undefined) throw new BusinessRuleError("deepest level failed")
      const invoked = operation.invoke(definitions[childName]!, {})
      if (catchAt === name) await invoked.catch(() => undefined)
      else await invoked
      return id
    },
  })
  definitions.l2 = level("l2", "l3")
  definitions.l3 = level("l3", undefined)
  return level("l1", "l2")
}

/**
 * `abort-parent` on a real adapter: a failure three levels deep aborts the root and leaves no row, audit or
 * outbox record from any level, whether the failure propagates or an enclosing handler catches it. On a provider
 * without interactive transactions (D1) the composition is refused up front; nothing is written either way.
 */
export async function assertNestedAbortParent(harness: NestedDurableEffectsHarness, prefix: string, refusal?: string): Promise<void> {
  const { environment } = nestedOperations(harness, prefix)
  for (const catchAt of ["none", "l1", "l2"] as const) {
    const runPrefix = `${prefix}-${catchAt}`
    const run = runOperation({ operation: environment(), definition: failingChain(runPrefix, catchAt), input: {} })
    if (refusal) await expect(run).rejects.toThrow(refusal)
    else await expect(run).rejects.toThrow()
    for (const name of ["l1", "l2", "l3"]) expect(await harness.counts(`${runPrefix}-${name}`)).toEqual({ items: 0, audit: 0, outbox: 0 })
  }
}
