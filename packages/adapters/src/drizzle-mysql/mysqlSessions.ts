import { createProviderSessionRegistry } from "../drizzle-shared/providerSessionRegistry"
import type { MySqlDatabaseLike } from "./drizzleRepository"

export const mySqlSessions = createProviderSessionRegistry<MySqlDatabaseLike>("No Drizzle MySQL session found for this persistence provider")

/** Databases that are a transaction scope (the callback's `tx`). Read only by the operation binding. */
export const mySqlTransactionScopes = new WeakSet<object>()
