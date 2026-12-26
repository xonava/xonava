import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { registerGovernanceEntitiesOn } from "../drizzle-shared/governanceEntities"
import type { DrizzleEntityRegistry } from "./drizzlePersistenceProvider"
import { sql } from "drizzle-orm"
import type { AnyPgTable } from "drizzle-orm/pg-core"
import type { FrameworkDataScrubber, GovernanceRequestStore, SubjectKeyStore } from "@xonava/core/governance"
import type { PgFrameworkSchema } from "./schema/frameworkSchema"
import { drizzleFrameworkScrubber, drizzleGovernanceRequestStore, drizzleSubjectKeyStore, type GovernanceDialect, type GovernanceScrubberOptions, type GovernanceScrubTables } from "../drizzle-shared/governanceStores"
import { getAffectedRows } from "./pgUtils"

const dialect: GovernanceDialect = { database: "postgres", affectedRows: getAffectedRows, asText: (column) => sql`${column}::text` }

/** Export and erasure requests. `table` is the framework `governanceRequests` table. */
export const createDrizzlePgGovernanceRequestStore = (db: unknown, table: AnyPgTable): GovernanceRequestStore => explainMissingDomain(drizzleGovernanceRequestStore(db, table, dialect), "postgres")
/** Per-subject data keys. `table` is the framework `governanceSubjectKeys` table. */
export const createDrizzlePgSubjectKeyStore = (db: unknown, table: AnyPgTable): SubjectKeyStore => explainMissingDomain(drizzleSubjectKeyStore(db, table, dialect), "postgres")
/** Every table of the framework schema a scrub can rewrite; the scrubber leaves out the ones of domains the database does not hold. */
export const pgGovernanceScrubTables = (schema: PgFrameworkSchema): GovernanceScrubTables => ({
  schemaVersion: schema.schemaVersion, audit: schema.auditRecords, outbox: schema.outboxEvents, idempotency: schema.idempotencyReceipts, jobs: schema.jobs,
  temporalHeads: schema.temporalHeads, temporalRevisions: schema.temporalRevisions, temporalSnapshots: schema.temporalSnapshots,
  approvals: schema.approvals, approvalDecisions: schema.approvalDecisions, webhookDeliveries: schema.webhookDeliveries,
  notifications: schema.notifications, notificationPreferences: schema.notificationPreferences, serviceAccounts: schema.serviceAccounts, apiKeys: schema.apiKeys,
})
/** Erases a subject's values from the framework tables given in `tables`: every table of the domains this database holds. */
export const createDrizzlePgGovernanceScrubber = (db: unknown, tables: GovernanceScrubTables, options?: GovernanceScrubberOptions): FrameworkDataScrubber => explainMissingDomain(drizzleFrameworkScrubber(db, tables, dialect, options), "postgres")
/** Registers the governance tables in the registry of the application's provider, so governance management can write them. */
export function registerPgGovernanceEntities(registry: DrizzleEntityRegistry, tables: { readonly governanceHolds: AnyPgTable; readonly governanceRequests: AnyPgTable }): DrizzleEntityRegistry {
  registerGovernanceEntitiesOn<AnyPgTable>(registry, tables)
  return registry
}
