import { createProviderSessionRegistry } from "../drizzle-shared/providerSessionRegistry"
import type { MySqlDatabaseLike } from "./drizzleRepository"

export const mySqlSessions = createProviderSessionRegistry<MySqlDatabaseLike>("No Drizzle MySQL session found for this persistence provider")
