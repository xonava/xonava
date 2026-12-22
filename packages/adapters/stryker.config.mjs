// Mutation testing for @xonava/adapters . Gate: adapters http/ and drizzle-shared/ >= 70 %.
//
// `npm run test:mutation -w @xonava/adapters` mutates the whole package and is the enforcing command: it exits
// non-zero when the score falls below thresholds.break. Until the per-module work packages land the
// package is below the gate, so it is expected to fail; it is deliberately not part of `npm test` or any verify script.
//
// Run one module alone. The break threshold still applies; set XONAVA_MUTATION_BREAK=0 to only measure:
//   XONAVA_MUTATION_BREAK=0 npm run test:mutation -w @xonava/adapters -- --mutate "src/<module>/**/*.ts,!src/**/__tests__/**"
// The incremental file (.stryker-tmp/incremental.json) is gitignored; reuse it to re-run only changed mutants.
// Mutation runs execute tests in parallel workers on a busy machine; loosen the wall-clock budgets of timing-sensitive
// tests (see vitest.config.ts) so that a slow dry run is not mistaken for a failing suite.
process.env.XONAVA_TIMING_SCALE ??= "4"
// Tests that push megabytes through hot loops (src/__tests__/mutationRun.ts in core) stay out of mutation runs.
process.env.XONAVA_MUTATION_RUN = "1"

// Gate from the quality table; XONAVA_MUTATION_BREAK overrides it for baseline measurements.
const gate = Number(process.env.XONAVA_MUTATION_BREAK ?? "70")

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: "vitest",
  vitest: { configFile: "vitest.config.ts" },
  // src/cli/bin.ts is one line (`process.exit(await main(process))`); everything it calls is mutated and tested in src/cli/main.ts.
  // The starter's templates are data rendered from the examples (scripts/starter), checked by verify:starter, not logic to mutate.
  mutate: ["src/**/*.ts", "!src/**/*.test.ts", "!src/**/__tests__/**", "!src/**/*.d.ts", "!src/cli/bin.ts", "!src/cli/starter/templates.generated.ts"],
  coverageAnalysis: "perTest",
  incremental: true,
  incrementalFile: ".stryker-tmp/incremental.json",
  // Mutate in place: a sandbox copy would break the tsconfig.base.json and cross-package paths of the monorepo.
  // Stryker restores the originals afterwards; if a run is killed, `git checkout -- src` undoes any leftover mutation.
  inPlace: true,
  tempDirName: ".stryker-tmp/sandbox",
  cleanTempDir: true,
  reporters: ["clear-text", "progress", "json"],
  jsonReporter: { fileName: ".stryker-tmp/reports/mutation.json" },
  thresholds: { high: 90, low: Math.max(gate, 70), break: gate },
  // The initial (unmutated) run of the largest slice takes about 4 of the default 5 minutes on a 4-core machine; leave room.
  dryRunTimeoutMinutes: 15,
  timeoutMS: 10000,
  timeoutFactor: 2,
  concurrency: 4,
  ignoreStatic: true,
}
