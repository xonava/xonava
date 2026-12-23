import { registerGovernanceEntitiesOn } from "../drizzle-shared/governanceEntities"
import type { DrizzleEntityRegistry } from "./drizzlePersistenceProvider"
import { sql } from "drizzle-orm"
import type { AnyPgTable } from "drizzle-orm/pg-core"
import type { AuditKeyring } from "@xonava/core/events"
import type { FrameworkDataScrubber, GovernanceRequestStore, SubjectKeyStore } from "@xonava/core/governance"
import { drizzleFrameworkScrubber, drizzleGovernanceRequestStore, drizzleSubjectKeyStore, type GovernanceDialect, type GovernanceScrubTables } from "../drizzle-shared/governanceStores"
import { getAffectedRows } from "./pgUtils"

const dialect: GovernanceDialect = { affectedRows: getAffectedRows, asText: (column) => sql`${column}::text` }

/** Export and erasure requests. `table` is the framework `governanceRequests` table. */
export const createDrizzlePgGovernanceRequestStore = (db: unknown, table: AnyPgTable): GovernanceRequestStore => drizzleGovernanceRequestStore(db, table, dialect)
/** Per-subject data keys. `table` is the framework `governanceSubjectKeys` table. */
export const createDrizzlePgSubjectKeyStore = (db: unknown, table: AnyPgTable): SubjectKeyStore => drizzleSubjectKeyStore(db, table, dialect)
/** Erases a subject's values from the framework tables given in `tables`. */
export const createDrizzlePgGovernanceScrubber = (db: unknown, tables: GovernanceScrubTables, options?: { readonly auditKeyring?: AuditKeyring }): FrameworkDataScrubber => drizzleFrameworkScrubber(db, tables, dialect, options)
/** Registers the governance tables in the registry of the application's provider, so governance management can write them. */
export function registerPgGovernanceEntities(registry: DrizzleEntityRegistry, tables: { readonly governanceHolds: AnyPgTable; readonly governanceRequests: AnyPgTable }): DrizzleEntityRegistry {
  registerGovernanceEntitiesOn<AnyPgTable>(registry, tables)
  return registry
}
