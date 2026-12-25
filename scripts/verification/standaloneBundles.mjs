import { build } from "esbuild"

/** Folders of small shared helpers that any domain may bring along. */
const SHARED = ["domain", "kernel", "serialization", "spec", "telemetry"]
/** Single helper files that live in a larger domain: time limits, aborts, and waiting for work that may fail. */
const SHARED_FILES = ["operation/deadline.ts", "operation/ioGuard.ts", "resilience/abortSignal.ts", "resilience/bestEffort.ts"]

/**
 * One bundle per domain that works alone (packages/testing/fixtures/consumption), with the core folders it may contain besides
 * its own and the shared ones. Anything else means that one domain pulls in another.
 */
export const STANDALONE_BUNDLES = {
  abac: ["abac"],
  cache: ["cache"],
  "rate-limit": ["rate-limit"],
  telemetry: ["telemetry"],
  quota: ["quota"],
  resilience: ["resilience"],
  rules: ["rules"],
  "business-calendar": ["business-calendar"],
  "feature-flags": ["feature-flags"],
  secrets: ["secrets"],
  encryption: ["encryption"],
  serialization: ["serialization"],
  health: ["health"],
  query: ["query"],
  live: ["live"],
  "object-store": ["object-store"],
  persistence: ["persistence"],
  "cache-telemetry": ["cache"],
  "rate-limit-telemetry": ["rate-limit"],
  "query-persistence": ["query", "persistence"],
}

/** The core files whose code ends up in the bundle of `contents`, which imports `@xonava/core/...`. */
export async function bundledFiles(contents, coreRoot) {
  const result = await build({ absWorkingDir: coreRoot, alias: { "@xonava/core": coreRoot }, stdin: { contents, resolveDir: coreRoot, sourcefile: "fixture.ts", loader: "ts" }, bundle: true, format: "esm", platform: "neutral", treeShaking: true, write: false, outfile: "bundle.js", metafile: true, logLevel: "silent" })
  const inputs = Object.values(result.metafile.outputs).flatMap((output) => Object.entries(output.inputs)).filter(([path, { bytesInOutput }]) => path !== "fixture.ts" && bytesInOutput > 0)
  return inputs.map(([path]) => path.split("\\").join("/")).sort()
}

export function foreignDomainFailures(name, files, allowed) {
  if (files.length === 0) return [`the ${name} bundle contains no core code, so it proves nothing`]
  return files
    .filter((file) => !SHARED_FILES.includes(file) && ![...SHARED, ...allowed].includes(file.split("/")[0]))
    .map((file) => `the ${name} bundle contains ${file}, which belongs to another domain`)
}
