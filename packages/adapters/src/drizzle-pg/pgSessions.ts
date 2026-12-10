import { createProviderSessionRegistry } from "../drizzle-shared/providerSessionRegistry"
import type { DrizzleSessionLike } from "./drizzleRepository"

export const pgSessions = createProviderSessionRegistry<DrizzleSessionLike>("No Drizzle session found for this persistence provider")

import type { PgDatabaseLike } from "./pgSession"

/** The Drizzle database or transaction a provider runs on, and whether it is a transaction. Read only by the operation binding. */
export const pgRawDatabases = createProviderSessionRegistry<{ readonly db: PgDatabaseLike; readonly inTransaction: boolean }>("No Drizzle database found for this persistence provider")
