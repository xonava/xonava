import { UnavailableError } from "@xonava/core/domain"
import { createCachingSecretProvider, createEnvSecretProvider } from "@xonava/adapters/secrets"
import { runSecretProviderConformanceTests } from "../src/contracts/secret-provider"

// Every optional part of the harness, over the environment provider behind the cache. The vault providers run this suite
// in packages/adapters/src/secrets/__tests__.
runSecretProviderConformanceTests("cached environment", () => {
  const source: Record<string, string> = { TEXT: "wf-text-1", BIN: "AAEC", V1: "wf-old-1", V2: "wf-new-1" }
  const environment = createEnvSecretProvider({ source, keys: { text: "TEXT", binary: { variable: "BIN", encoding: "base64" }, versioned: { current: "2", versions: { "1": "V1", "2": "V2" } } } })
  let reads = 0
  const provider = createCachingSecretProvider({ resolve: (reference, options) => { reads++; return environment.resolve(reference, options) } }, { ttlMs: 1 })
  return {
    provider,
    providerName: "env",
    text: { key: "text", value: "wf-text-1" },
    binary: { key: "binary", value: Uint8Array.from([0, 1, 2]) },
    missingKey: "absent",
    versioned: { key: "versioned", old: { version: "1", value: "wf-old-1" }, current: { version: "2", value: "wf-new-1" } },
    rotate: async () => {
      source.TEXT = "wf-text-2"
      await new Promise((resolve) => setTimeout(resolve, 5))
      return "wf-text-2"
    },
    failing: { provider: createCachingSecretProvider({ resolve: () => Promise.reject(new Error("wf-marker-value")) }), key: "text", marker: "wf-marker-value" },
    storeRequests: () => reads,
  }
})
