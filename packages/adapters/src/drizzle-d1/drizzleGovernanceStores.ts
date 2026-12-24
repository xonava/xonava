import { registerGovernanceEntitiesOn } from "../drizzle-shared/governanceEntities"
import type { DrizzleEntityRegistry } from "./drizzlePersistenceProvider"
import { sql } from "drizzle-orm"
import type { AnySQLiteTable } from "drizzle-orm/sqlite-core"
import type { AuditKeyring } from "@xonava/core/events"
import type { FrameworkDataScrubber, GovernanceRequestStore, SubjectKeyStore } from "@xonava/core/governance"
import { drizzleFrameworkScrubber, drizzleGovernanceRequestStore, drizzleSubjectKeyStore, type GovernanceDialect, type GovernanceScrubTables } from "../drizzle-shared/governanceStores"
import { getAffectedRows } from "./d1Utils"

const dialect: GovernanceDialect = { affectedRows: getAffectedRows, asText: (column) => sql`${column}` }

/** Export and erasure requests. `table` is the framework `governanceRequests` table. */
export const createDrizzleD1GovernanceRequestStore = (db: unknown, table: AnySQLiteTable): GovernanceRequestStore => drizzleGovernanceRequestStore(db, table, dialect)
/** Per-subject data keys. `table` is the framework `governanceSubjectKeys` table. */
export const createDrizzleD1SubjectKeyStore = (db: unknown, table: AnySQLiteTable): SubjectKeyStore => drizzleSubjectKeyStore(db, table, dialect)
/** Erases a subject's values from the framework tables given in `tables`. */
export const createDrizzleD1GovernanceScrubber = (db: unknown, tables: GovernanceScrubTables, options?: { readonly auditKeyring?: AuditKeyring }): FrameworkDataScrubber => drizzleFrameworkScrubber(db, tables, dialect, options)
/** Registers the governance tables in the registry of the application's provider, so governance management can write them. */
export function registerD1GovernanceEntities(registry: DrizzleEntityRegistry, tables: { readonly governanceHolds: AnySQLiteTable; readonly governanceRequests: AnySQLiteTable }): DrizzleEntityRegistry {
  registerGovernanceEntitiesOn<AnySQLiteTable>(registry, tables)
  return registry
}
