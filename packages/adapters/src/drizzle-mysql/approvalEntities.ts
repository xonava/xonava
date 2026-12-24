import type { AnyMySqlTable } from "drizzle-orm/mysql-core"
import { registerApprovalEntitiesOn } from "../drizzle-shared/approvalEntities"
import type { DrizzleMySqlEntityRegistry } from "./drizzlePersistenceProvider"
import { xonavaApprovalDecisions, xonavaApprovals } from "./schema/frameworkSchema"

/** Registers the approval tables in the registry of the application's provider, so the approval service can use them. Pass `tables` when they live in another schema or under other names. */
export function registerMySqlApprovalEntities(registry: DrizzleMySqlEntityRegistry, tables: { readonly approvals: AnyMySqlTable; readonly approvalDecisions: AnyMySqlTable } = { approvals: xonavaApprovals, approvalDecisions: xonavaApprovalDecisions }): DrizzleMySqlEntityRegistry {
  registerApprovalEntitiesOn<AnyMySqlTable>(registry, tables)
  return registry
}
