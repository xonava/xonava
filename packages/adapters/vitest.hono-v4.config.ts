import { defineConfig, mergeConfig } from "vitest/config"
import base from "./vitest.config"

/**
 * Runs every test that imports Hono against Hono 4 (the `hono-v4` alias of the lowest supported major, kept in
 * devDependencies). The default configuration runs them against Hono 5. The peer range covers both majors.
 */
export default mergeConfig(base, defineConfig({
  resolve: { alias: [{ find: /^hono(\/.*)?$/, replacement: "hono-v4$1" }] },

}))
