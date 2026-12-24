import type { AnySQLiteTable } from "drizzle-orm/sqlite-core"
import { registerApprovalEntitiesOn } from "../drizzle-shared/approvalEntities"
import type { DrizzleEntityRegistry } from "./drizzlePersistenceProvider"
import { xonavaApprovalDecisions, xonavaApprovals } from "./schema/frameworkSchema"

/** Registers the approval tables in the registry of the application's provider, so the approval service can use them. Pass `tables` when they live in another schema or under other names. */
export function registerD1ApprovalEntities(registry: DrizzleEntityRegistry, tables: { readonly approvals: AnySQLiteTable; readonly approvalDecisions: AnySQLiteTable } = { approvals: xonavaApprovals, approvalDecisions: xonavaApprovalDecisions }): DrizzleEntityRegistry {
  registerApprovalEntitiesOn<AnySQLiteTable>(registry, tables)
  return registry
}
