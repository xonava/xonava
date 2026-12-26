import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { registerGovernanceEntitiesOn } from "../drizzle-shared/governanceEntities"
import type { DrizzleMySqlEntityRegistry } from "./drizzlePersistenceProvider"
import { sql } from "drizzle-orm"
import type { AnyMySqlTable } from "drizzle-orm/mysql-core"
import type { FrameworkDataScrubber, GovernanceRequestStore, SubjectKeyStore } from "@xonava/core/governance"
import type { MySqlFrameworkSchema } from "./schema/frameworkSchema"
import { drizzleFrameworkScrubber, drizzleGovernanceRequestStore, drizzleSubjectKeyStore, type GovernanceDialect, type GovernanceScrubberOptions, type GovernanceScrubTables } from "../drizzle-shared/governanceStores"
import { getMySqlAffectedRows } from "./mysqlUtils"

const dialect: GovernanceDialect = { database: "mysql", affectedRows: getMySqlAffectedRows, asText: (column) => sql`CAST(${column} AS CHAR)` }

/** Export and erasure requests. `table` is the framework `governanceRequests` table. */
export const createDrizzleMySqlGovernanceRequestStore = (db: unknown, table: AnyMySqlTable): GovernanceRequestStore => explainMissingDomain(drizzleGovernanceRequestStore(db, table, dialect), "mysql")
/** Per-subject data keys. `table` is the framework `governanceSubjectKeys` table. */
export const createDrizzleMySqlSubjectKeyStore = (db: unknown, table: AnyMySqlTable): SubjectKeyStore => explainMissingDomain(drizzleSubjectKeyStore(db, table, dialect), "mysql")
/** Every table of the framework schema a scrub can rewrite; the scrubber leaves out the ones of domains the database does not hold. */
export const mysqlGovernanceScrubTables = (schema: MySqlFrameworkSchema): GovernanceScrubTables => ({
  schemaVersion: schema.schemaVersion, audit: schema.audit, outbox: schema.outbox, idempotency: schema.idempotency, jobs: schema.jobs,
  temporalHeads: schema.temporalHeads, temporalRevisions: schema.temporalRevisions, temporalSnapshots: schema.temporalSnapshots,
  approvals: schema.approvals, approvalDecisions: schema.approvalDecisions, webhookDeliveries: schema.webhookDeliveries,
  notifications: schema.notifications, notificationPreferences: schema.notificationPreferences, serviceAccounts: schema.serviceAccounts, apiKeys: schema.apiKeys,
})
/** Erases a subject's values from the framework tables given in `tables`: every table of the domains this database holds. */
export const createDrizzleMySqlGovernanceScrubber = (db: unknown, tables: GovernanceScrubTables, options?: GovernanceScrubberOptions): FrameworkDataScrubber => explainMissingDomain(drizzleFrameworkScrubber(db, tables, dialect, options), "mysql")
/** Registers the governance tables in the registry of the application's provider, so governance management can write them. */
export function registerMySqlGovernanceEntities(registry: DrizzleMySqlEntityRegistry, tables: { readonly governanceHolds: AnyMySqlTable; readonly governanceRequests: AnyMySqlTable }): DrizzleMySqlEntityRegistry {
  registerGovernanceEntitiesOn<AnyMySqlTable>(registry, tables)
  return registry
}
