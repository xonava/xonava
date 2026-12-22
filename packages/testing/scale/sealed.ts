import { createFieldEncryption, reencryptFields, type FieldKeyScope } from "@xonava/core/encryption"
import { Predicate } from "@xonava/core/domain"
import type { EntityDescriptor, PersistenceProvider, UnversionedEntityDescriptor } from "@xonava/core/persistence"
import type { ScaleScenario } from "./scaleSuite.js"

/** The encrypted entity of the scale suite: a tenant's rows with one blind-indexed field. Its table has an index on (tenant, index). */
export interface ScaleSealed { id: string; tenantId: string; secret: string; secretIndex: string | null }
export const SCALE_SEALED = "scaleSealed"
export const scaleSealedDescriptor: EntityDescriptor<ScaleSealed> = {
  name: SCALE_SEALED, primaryKey: "id", tenantField: "tenantId",
  fields: { id: { type: "string" }, tenantId: { type: "string" }, secret: { type: "string", encrypted: { blindIndex: { field: "secretIndex" } } }, secretIndex: { type: "string", nullable: true } },
}

let version = 1
const key = async (scope: FieldKeyScope, keyId: string) => ({ id: keyId, material: new Uint8Array(32).fill(Number(keyId.slice(1)) + (scope.purpose === "index" ? 100 : 0)) })
/** A key source whose encryption key `rotate` moves on, so the re-encryption batch always has rows to move. */
export const scaleEncryption = createFieldEncryption({ keys: { currentKey: (scope) => key(scope, scope.purpose === "index" ? "v1" : `v${version}`), keyById: key } })

const repository = (provider: PersistenceProvider) => provider.repository<ScaleSealed>(scaleSealedDescriptor as UnversionedEntityDescriptor<ScaleSealed>)

/** A few real rows, ahead of the bulk of the table in id order. The bulk holds filler that no scenario opens. */
export async function seedSealedRows(provider: PersistenceProvider): Promise<void> {
  for (let i = 1; i <= 5; i += 1) await repository(provider).insert({ id: `a-${i}`, tenantId: "t1", secret: `scale-${i}` })
}

export function sealedScenarios(provider: () => PersistenceProvider): ScaleScenario[] {
  return [
    { name: "encrypted field: equality lookup through the blind index", touches: /scale_sealed/i, rowsReadBudget: 100, run: async () => {
      const page = await repository(provider()).findMany({ filter: Predicate.and(Predicate.eq("tenantId", "t1"), Predicate.eq("secret", "scale-3")), pagination: { kind: "offset", page: 1, pageSize: 25 } })
      if (page.rows.length !== 1) throw new Error(`lookup found ${page.rows.length} rows`)
    } },
    { name: "encrypted field: one re-encryption batch, its page read and its guarded updates", touches: /scale_sealed/i, rowsReadBudget: 200, run: async () => {
      version += 1
      const result = await reencryptFields({ persistence: provider(), entity: scaleSealedDescriptor, tenantId: "t1", limit: 5 })
      if (result.rewritten !== 5) throw new Error(`re-encryption rewrote ${result.rewritten} rows`)
    } },
  ]
}
