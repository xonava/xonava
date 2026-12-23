import { registerGovernanceEntitiesOn } from "../drizzle-shared/governanceEntities"
import type { DrizzleMySqlEntityRegistry } from "./drizzlePersistenceProvider"
import { sql } from "drizzle-orm"
import type { AnyMySqlTable } from "drizzle-orm/mysql-core"
import type { AuditKeyring } from "@xonava/core/events"
import type { FrameworkDataScrubber, GovernanceRequestStore, SubjectKeyStore } from "@xonava/core/governance"
import { drizzleFrameworkScrubber, drizzleGovernanceRequestStore, drizzleSubjectKeyStore, type GovernanceDialect, type GovernanceScrubTables } from "../drizzle-shared/governanceStores"
import { getMySqlAffectedRows } from "./mysqlUtils"

const dialect: GovernanceDialect = { affectedRows: getMySqlAffectedRows, asText: (column) => sql`CAST(${column} AS CHAR)` }

/** Export and erasure requests. `table` is the framework `governanceRequests` table. */
export const createDrizzleMySqlGovernanceRequestStore = (db: unknown, table: AnyMySqlTable): GovernanceRequestStore => drizzleGovernanceRequestStore(db, table, dialect)
/** Per-subject data keys. `table` is the framework `governanceSubjectKeys` table. */
export const createDrizzleMySqlSubjectKeyStore = (db: unknown, table: AnyMySqlTable): SubjectKeyStore => drizzleSubjectKeyStore(db, table, dialect)
/** Erases a subject's values from the framework tables given in `tables`. */
export const createDrizzleMySqlGovernanceScrubber = (db: unknown, tables: GovernanceScrubTables, options?: { readonly auditKeyring?: AuditKeyring }): FrameworkDataScrubber => drizzleFrameworkScrubber(db, tables, dialect, options)
/** Registers the governance tables in the registry of the application's provider, so governance management can write them. */
export function registerMySqlGovernanceEntities(registry: DrizzleMySqlEntityRegistry, tables: { readonly governanceHolds: AnyMySqlTable; readonly governanceRequests: AnyMySqlTable }): DrizzleMySqlEntityRegistry {
  registerGovernanceEntitiesOn<AnyMySqlTable>(registry, tables)
  return registry
}
