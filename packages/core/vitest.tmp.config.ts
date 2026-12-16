import { defineConfig, mergeConfig } from "vitest/config"
import base from "./vitest.config"
export default mergeConfig(base, defineConfig({ test: { chaiConfig: { truncateThreshold: 0 }, setupFiles: ["/tmp/x/capture.setup.ts"] } }))
