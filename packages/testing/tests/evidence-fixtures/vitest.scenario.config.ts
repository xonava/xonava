import { defineConfig } from "vitest/config"

// Runs only the evidence scenario fixtures, one scenario per process. Not used by `npm test`.
export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["*.scenario.ts"],
    pool: "forks",
  },
})
