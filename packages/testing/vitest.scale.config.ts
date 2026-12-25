import { defineConfig, mergeConfig } from "vitest/config"
import base from "./vitest.config.js"
import { engineAlias } from "./vitest.sqlite-engine.js"

/** The scale suite seeds tens of thousands of rows per table, so its hooks and tests get minutes, not seconds. */
export default mergeConfig(base, defineConfig({ resolve: { alias: engineAlias }, test: { include: ["scale/**/*.scale.test.ts"], testTimeout: 120_000, hookTimeout: 600_000, fileParallelism: false } }))
