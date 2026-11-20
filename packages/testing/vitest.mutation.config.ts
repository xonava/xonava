import { defineConfig } from "vitest/config"

// Mutation runs use only the hermetic unit tests for the evidence producer. The DB-backed conformance and crash
// suites need live services, and tests/conformanceEvidenceVitest.test.ts spawns vitest processes; neither belongs here.
export default defineConfig({
  test: {
    include: ["tests/guaranteeEvidence.test.ts"],
    pool: "forks",
  },
})
