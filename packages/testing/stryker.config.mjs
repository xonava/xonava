// Mutation testing for @xonava/testing. Scope: the conformance evidence producer, src/conformance/guaranteeEvidence.ts.
//
// `npm run test:mutation -w @xonava/testing` mutates that module and runs only the hermetic unit tests in
// tests/guaranteeEvidence.test.ts (vitest.mutation.config.ts). It exits non-zero when the score falls below
// thresholds.break. The DB-backed conformance and crash suites and the spawned-vitest scenarios are deliberately outside
// the mutation run: they need live services or child processes.
//
// Measure only, without the break gate:
//   XONAVA_MUTATION_BREAK=0 npm run test:mutation -w @xonava/testing
// The incremental file (.stryker-tmp/incremental.json) is gitignored; reuse it to re-run only changed mutants.
process.env.XONAVA_MUTATION_RUN = "1"

// Gate matches core's; XONAVA_MUTATION_BREAK overrides it for baseline measurements.
const gate = Number(process.env.XONAVA_MUTATION_BREAK ?? "80")

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: "vitest",
  vitest: { configFile: "vitest.mutation.config.ts" },
  mutate: ["src/conformance/guaranteeEvidence.ts"],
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
  dryRunTimeoutMinutes: 15,
  timeoutMS: 10000,
  timeoutFactor: 2,
  concurrency: 4,
  ignoreStatic: true,
}
