import { projectResponseRecord, resolveFieldReadOverrides } from "@xonava/core/domain"
import type { EntityDescriptor } from "@xonava/core/persistence"
import type { AbacBundle } from "../../server"

/**
 * One stored record as this caller may see it: only declared fields, each allowed, masked or left out by the entity's field rules.
 * `record` must be the row as it is stored, because the rules are decided on its values.
 */
export function projectRecordFor<TRow extends Record<string, unknown>>(args: {
  readonly entity: EntityDescriptor<any>
  readonly moduleKey: string
  readonly record: TRow
  readonly bundle: AbacBundle | undefined
}): TRow {
  const { entity, moduleKey, record, bundle } = args
  return projectResponseRecord({ entity, record, ...(bundle ? { overrides: resolveFieldReadOverrides({ policies: bundle.policies, moduleKey, record }) } : {}) })
}
