import type { AnyPgTable } from "drizzle-orm/pg-core"
import { registerApprovalEntitiesOn } from "../drizzle-shared/approvalEntities"
import type { DrizzleEntityRegistry } from "./drizzlePersistenceProvider"
import { xonavaApprovalDecisions, xonavaApprovals } from "./schema/frameworkSchema"

/** Registers the approval tables in the registry of the application's provider, so the approval service can use them. Pass `tables` when they live in another schema or under other names. */
export function registerPgApprovalEntities(registry: DrizzleEntityRegistry, tables: { readonly approvals: AnyPgTable; readonly approvalDecisions: AnyPgTable } = { approvals: xonavaApprovals, approvalDecisions: xonavaApprovalDecisions }): DrizzleEntityRegistry {
  registerApprovalEntitiesOn<AnyPgTable>(registry, tables)
  return registry
}
