import { defineConfig, mergeConfig } from "vitest/config"
import base from "./vitest.config.js"

/**
 * Benchmarks that need real PostgreSQL and MySQL servers (FRAMEWORK_TEST_PG_URL, FRAMEWORK_TEST_MYSQL_URL). They are not part of the
 * `npm run bench` gate, which runs without databases; run them with `npm run bench:abac-pushdown -w @xonava/testing`.
 */
export default mergeConfig(base, defineConfig({ test: { benchmark: { include: ["benchdb/**/*.bench.ts"] } } }))
