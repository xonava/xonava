import { configDefaults, defineConfig, mergeConfig } from "vitest/config"
import base, { timingScale } from "./vitest.config.js"
import { engineAlias, engineEnv, engineExclude } from "./vitest.sqlite-engine.js"
const certificationTimeout = (Number(process.env.FRAMEWORK_CRASH_REPETITIONS ?? "1") >= 20 ? 180_000 : 30_000) * timingScale

// XONAVA_QUERY_MONITOR=1 runs the same suites with the query monitor wrapped around every driver they open.
const setupFiles = process.env.XONAVA_QUERY_MONITOR === "1" ? ["integration/queryMonitorSetup.ts"] : []

export default mergeConfig(base, defineConfig({ resolve: { alias: engineAlias }, test: { env: engineEnv, exclude: [...configDefaults.exclude, ...engineExclude], setupFiles, include: ["integration/**/*.test.ts", "conformance/guarantees/**/*.test.ts", "crash/**/*.test.ts"], testTimeout: certificationTimeout, hookTimeout: certificationTimeout, fileParallelism: false } }))
