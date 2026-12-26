import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { registerGovernanceEntitiesOn } from "../drizzle-shared/governanceEntities"
import type { DrizzleEntityRegistry } from "./drizzlePersistenceProvider"
import { sql } from "drizzle-orm"
import type { AnySQLiteTable } from "drizzle-orm/sqlite-core"
import type { FrameworkDataScrubber, GovernanceRequestStore, SubjectKeyStore } from "@xonava/core/governance"
import type { D1FrameworkSchema } from "./schema/frameworkSchema"
import { drizzleFrameworkScrubber, drizzleGovernanceRequestStore, drizzleSubjectKeyStore, type GovernanceDialect, type GovernanceScrubberOptions, type GovernanceScrubTables } from "../drizzle-shared/governanceStores"
import { getAffectedRows } from "./d1Utils"

const dialect: GovernanceDialect = { database: "d1", affectedRows: getAffectedRows, asText: (column) => sql`${column}` }

/** Export and erasure requests. `table` is the framework `governanceRequests` table. */
export const createDrizzleD1GovernanceRequestStore = (db: unknown, table: AnySQLiteTable): GovernanceRequestStore => explainMissingDomain(drizzleGovernanceRequestStore(db, table, dialect), "d1")
/** Per-subject data keys. `table` is the framework `governanceSubjectKeys` table. */
export const createDrizzleD1SubjectKeyStore = (db: unknown, table: AnySQLiteTable): SubjectKeyStore => explainMissingDomain(drizzleSubjectKeyStore(db, table, dialect), "d1")
/** Every table of the framework schema a scrub can rewrite; the scrubber leaves out the ones of domains the database does not hold. */
export const d1GovernanceScrubTables = (schema: D1FrameworkSchema): GovernanceScrubTables => ({
  schemaVersion: schema.schemaVersion, audit: schema.auditRecords, outbox: schema.outboxEvents, idempotency: schema.idempotencyReceipts, jobs: schema.jobs,
  temporalHeads: schema.temporalHeads, temporalRevisions: schema.temporalRevisions, temporalSnapshots: schema.temporalSnapshots,
  approvals: schema.approvals, approvalDecisions: schema.approvalDecisions, webhookDeliveries: schema.webhookDeliveries,
  notifications: schema.notifications, notificationPreferences: schema.notificationPreferences, serviceAccounts: schema.serviceAccounts, apiKeys: schema.apiKeys,
})
/** Erases a subject's values from the framework tables given in `tables`: every table of the domains this database holds. */
export const createDrizzleD1GovernanceScrubber = (db: unknown, tables: GovernanceScrubTables, options?: GovernanceScrubberOptions): FrameworkDataScrubber => explainMissingDomain(drizzleFrameworkScrubber(db, tables, dialect, options), "d1")
/** Registers the governance tables in the registry of the application's provider, so governance management can write them. */
export function registerD1GovernanceEntities(registry: DrizzleEntityRegistry, tables: { readonly governanceHolds: AnySQLiteTable; readonly governanceRequests: AnySQLiteTable }): DrizzleEntityRegistry {
  registerGovernanceEntitiesOn<AnySQLiteTable>(registry, tables)
  return registry
}
