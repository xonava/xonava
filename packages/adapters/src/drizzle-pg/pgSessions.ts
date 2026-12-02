import { createProviderSessionRegistry } from "../drizzle-shared/providerSessionRegistry"
import type { DrizzleSessionLike } from "./drizzleRepository"

export const pgSessions = createProviderSessionRegistry<DrizzleSessionLike>("No Drizzle session found for this persistence provider")
