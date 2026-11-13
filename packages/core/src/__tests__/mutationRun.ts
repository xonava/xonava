import { it } from "vitest"

/**
 * Stryker sets XONAVA_MUTATION_RUN=1 (see stryker.config.mjs) and instruments every statement of the mutated modules with
 * mutant switches and per-test coverage counters. A test that pushes megabytes through a per-character loop then runs
 * for minutes instead of a second, times out in the initial run, and stops the whole slice, and it would be re-run for
 * every mutant in that loop.
 *
 * `itUnlessMutationRun` declares such a test: it runs in `npm test` and under `--coverage` like any other test, and only
 * mutation analysis leaves it out. Use it only for inputs whose size is the point of the test (megabyte limits, 200 kB
 * complexity checks); the behaviour at the boundary must also be covered by a small-input test where the code allows it.
 */
export const MUTATION_RUN = process.env.XONAVA_MUTATION_RUN === "1"

export const itUnlessMutationRun: typeof it = MUTATION_RUN ? (it.skip as typeof it) : it
