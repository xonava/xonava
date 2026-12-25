import { defineConfig } from "vitest/config"
import path from "node:path"
// XONAVA_TIMING_SCALE (default 1, 4 under --coverage) loosens every wall-clock budget and vitest timeout for slow or loaded machines.
const parsedTimingScale = Number(process.env.XONAVA_TIMING_SCALE ?? (process.argv.includes("--coverage") ? "4" : "1"))
export const timingScale = Number.isFinite(parsedTimingScale) ? Math.max(1, parsedTimingScale) : 1
export default defineConfig({
  resolve: { alias: {
    // The adapters package depends on zod 4; a nested zod 3 here would make its ZodError checks miss schemas built by tests.
    "zod": path.resolve(import.meta.dirname, "../../node_modules/zod"),
    "@xonava/core/approval": path.resolve(import.meta.dirname, "../core/src/approval/index.ts"),
    "@xonava/core/bulk": path.resolve(import.meta.dirname, "../core/src/bulk/index.ts"),
    "@xonava/core/business-calendar": path.resolve(import.meta.dirname, "../core/src/business-calendar/index.ts"),
    "@xonava/core/domain": path.resolve(import.meta.dirname, "../core/src/domain/index.ts"),
    "@xonava/core/entity": path.resolve(import.meta.dirname, "../core/src/entity/index.ts"),
    "@xonava/core/execution": path.resolve(import.meta.dirname, "../core/src/execution/index.ts"),
    "@xonava/core/events": path.resolve(import.meta.dirname, "../core/src/events/index.ts"),
    "@xonava/core/operation": path.resolve(import.meta.dirname, "../core/src/operation/index.ts"),
    "@xonava/core/bootstrap": path.resolve(import.meta.dirname, "../core/src/bootstrap/index.ts"),
    "@xonava/core/security": path.resolve(import.meta.dirname, "../core/src/security/index.ts"),
    "@xonava/core/query": path.resolve(import.meta.dirname, "../core/src/query/index.ts"),
    "@xonava/core/persistence": path.resolve(import.meta.dirname, "../core/src/persistence/index.ts"),
    "@xonava/core/cache": path.resolve(import.meta.dirname, "../core/src/cache/index.ts"),
    "@xonava/core/rate-limit": path.resolve(import.meta.dirname, "../core/src/rate-limit/index.ts"),
    "@xonava/core/resilience": path.resolve(import.meta.dirname, "../core/src/resilience/index.ts"),
    "@xonava/core/telemetry": path.resolve(import.meta.dirname, "../core/src/telemetry/index.ts"),
    "@xonava/core/temporal": path.resolve(import.meta.dirname, "../core/src/temporal/index.ts"),
    "@xonava/core/sequence": path.resolve(import.meta.dirname, "../core/src/sequence/index.ts"),
    "@xonava/core/aggregate": path.resolve(import.meta.dirname, "../core/src/aggregate/index.ts"),
    "@xonava/core/rules": path.resolve(import.meta.dirname, "../core/src/rules/index.ts"),
    "@xonava/core/object-store": path.resolve(import.meta.dirname, "../core/src/object-store/index.ts"),
    "@xonava/core/storage": path.resolve(import.meta.dirname, "../core/src/storage/index.ts"),
    "@xonava/core/serialization": path.resolve(import.meta.dirname, "../core/src/serialization/index.ts"),
    "@xonava/core/workflow": path.resolve(import.meta.dirname, "../core/src/workflow/index.ts"),
    "@xonava/core/admin": path.resolve(import.meta.dirname, "../core/src/admin/index.ts"),
    "@xonava/core/secrets": path.resolve(import.meta.dirname, "../core/src/secrets/index.ts"),
    "@xonava/core/machine-identity": path.resolve(import.meta.dirname, "../core/src/machine-identity/index.ts"),
    "@xonava/core/encryption": path.resolve(import.meta.dirname, "../core/src/encryption/index.ts"),
    "@xonava/core/governance": path.resolve(import.meta.dirname, "../core/src/governance/index.ts"),
    "@xonava/core/webhooks": path.resolve(import.meta.dirname, "../core/src/webhooks/index.ts"),
    "@xonava/core/notifications": path.resolve(import.meta.dirname, "../core/src/notifications/index.ts"),
    "@xonava/core": path.resolve(import.meta.dirname, "../core/src/index.ts"),
    "@xonava/adapters/query-monitor": path.resolve(import.meta.dirname, "../adapters/src/query-monitor/index.ts"),
    "@xonava/adapters/client": path.resolve(import.meta.dirname, "../adapters/src/client/index.ts"),
    "@xonava/adapters/openapi": path.resolve(import.meta.dirname, "../adapters/src/openapi/index.ts"),
    "@xonava/adapters/bulk": path.resolve(import.meta.dirname, "../adapters/src/bulk/index.ts"),
    "@xonava/adapters/http": path.resolve(import.meta.dirname, "../adapters/src/http/index.ts"),
    "@xonava/adapters/server": path.resolve(import.meta.dirname, "../adapters/src/server/index.ts"),
    "@xonava/adapters/drizzle-d1/schema": path.resolve(import.meta.dirname, "../adapters/src/drizzle-d1/schema/index.ts"),
    "@xonava/adapters/drizzle-pg/schema": path.resolve(import.meta.dirname, "../adapters/src/drizzle-pg/schema/index.ts"),
    "@xonava/adapters/drizzle-mysql/schema": path.resolve(import.meta.dirname, "../adapters/src/drizzle-mysql/schema/index.ts"),
    "@xonava/adapters/drizzle-d1": path.resolve(import.meta.dirname, "../adapters/src/drizzle-d1/index.ts"),
    "@xonava/adapters/drizzle-pg": path.resolve(import.meta.dirname, "../adapters/src/drizzle-pg/index.ts"),
    "@xonava/adapters/secrets": path.resolve(import.meta.dirname, "../adapters/src/secrets/index.ts"),
    "@xonava/adapters/storage": path.resolve(import.meta.dirname, "../adapters/src/storage/index.ts"),
    "@xonava/adapters/cache": path.resolve(import.meta.dirname, "../adapters/src/cache/index.ts"),
    "@xonava/adapters/opentelemetry": path.resolve(import.meta.dirname, "../adapters/src/opentelemetry/index.ts"),
    "@xonava/adapters/drizzle-mysql": path.resolve(import.meta.dirname, "../adapters/src/drizzle-mysql/index.ts"),
    "@xonava/adapters/migrate": path.resolve(import.meta.dirname, "../adapters/src/migrate/index.ts"),
    "@xonava/adapters/cli": path.resolve(import.meta.dirname, "../adapters/src/cli/index.ts"),
    "@xonava/adapters": path.resolve(import.meta.dirname, "../adapters/src/index.ts"),
  }},
  test: {
    include: ["tests/**/*.test.ts"],
    // One process per test file: tests/guaranteeEvidence.test.ts changes the working directory, which threads would share.
    pool: "forks",
    // Hot-path benchmarks run through `npm run bench` (scripts/verification/verifyBenchmarks.mjs), never through `npm test`.
    benchmark: { include: ["bench/**/*.bench.ts"] },
    env: { XONAVA_TIMING_SCALE: String(timingScale) },
    ...(timingScale > 1 ? { testTimeout: 5_000 * timingScale, hookTimeout: 10_000 * timingScale } : {}),
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.test.ts",
        "src/**/__tests__/**",
        "src/**/*.d.ts",
      ],
      thresholds: {
        // Enforced ratchet floors for the testing package, measured when they were
        // introduced. Raise these only alongside tests; never lower them.
        lines: 98,
        statements: 97,
        functions: 97,
        branches: 87,
      },
    },
  },
})
