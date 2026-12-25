import { defineConfig, mergeConfig } from "vitest/config"
import path from "node:path"
import integration from "./vitest.integration.config.js"

/**
 * The guarantee conformance suites. They run the adapter build that the built-in certificate names: the adapter entry
 * points resolve to `packages/adapters/dist` (the files `adapterBuildId` hashes), not to the TypeScript sources the other
 * integration suites use. `@xonava/core` stays on its sources, as for every suite in this package. Build the adapters first.
 */
const dist = (entry: string) => path.resolve(import.meta.dirname, "../adapters/dist", entry)

export default mergeConfig(integration, defineConfig({
  resolve: { alias: {
    "@xonava/adapters/drizzle-d1/schema": dist("drizzle-d1/schema/index.js"),
    "@xonava/adapters/drizzle-pg/schema": dist("drizzle-pg/schema/index.js"),
    "@xonava/adapters/drizzle-mysql/schema": dist("drizzle-mysql/schema/index.js"),
    "@xonava/adapters/libsql": dist("libsql/index.js"),
    "@xonava/adapters/drizzle-d1": dist("drizzle-d1/index.js"),
    "@xonava/adapters/drizzle-pg": dist("drizzle-pg/index.js"),
    "@xonava/adapters/drizzle-mysql": dist("drizzle-mysql/index.js"),
    "@xonava/adapters/cache": dist("cache/index.js"),
  } },
  test: { env: { XONAVA_CONFORMANCE_ADAPTERS: "dist" } },
}))
