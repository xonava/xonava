import { evaluatePredicate, type PredicateNode } from "@xonava/core/domain"
import { API_KEY_ENTITY, MACHINE_IDENTITY_CLAIM_ENTITY, SERVICE_ACCOUNT_ENTITY, type MachineIdentityStore } from "@xonava/core/machine-identity"
import type { EntityDescriptor } from "@xonava/core/persistence"
import { createInMemorySemanticBatchProvider, type InMemorySemanticBatchProvider } from "./in-memory-semantic-batch.js"

/** A machine-identity store over the in-memory semantic batch provider, for tests. */
export function createInMemoryMachineIdentityStore(): MachineIdentityStore & { readonly provider: InMemorySemanticBatchProvider } {
  const provider = createInMemorySemanticBatchProvider()
  for (const entity of [SERVICE_ACCOUNT_ENTITY, API_KEY_ENTITY, MACHINE_IDENTITY_CLAIM_ENTITY]) provider.register(entity as never)
  return {
    provider,
    find<T>(entity: EntityDescriptor<T>, filter: PredicateNode, limit: number): Promise<readonly T[]> {
      const rows = provider.rows(entity.name).filter((row) => evaluatePredicate(row, filter))
      rows.sort((left, right) => String(left.id) < String(right.id) ? -1 : 1)
      return Promise.resolve(rows.slice(0, limit) as readonly T[])
    },
  }
}
