import { build } from "esbuild"

/** Folders of small shared helpers that any domain may bring along. */
const SHARED = ["domain", "kernel", "serialization", "spec", "telemetry"]
/** Single helper files that live in a larger domain: time limits, aborts, and waiting for work that may fail. */
const SHARED_FILES = ["operation/deadline.ts", "operation/ioGuard.ts", "operation/ioPorts.ts", "resilience/abortSignal.ts", "resilience/bestEffort.ts"]

/** What a stored piece of work needs to know for whom it runs. */
const AUTHORITY = ["security/durableExecutionAuthority.ts", "security/authorizedExecutionPlan.ts"]
/** Running a change as one authorized, audited, atomic operation, for the domains whose own changes are such operations. */
const OPERATION = [...AUTHORITY, "operation", "persistence", "bootstrap/runtimeCapabilities.ts", "entity/memberships.ts", "events/durability/audit.ts", "events/durability/auditReason.ts", "events/durability/auditRedaction.ts", "events/durability/outbox.ts", "resilience/backoff.ts"]

/**
 * One bundle per domain that works alone (packages/testing/fixtures/consumption), with the core folders and single files it
 * may contain besides the shared ones. Anything else means that one domain pulls in another.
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
  // The domains that keep their data in a database (docs/guides/use-one-domain-with-a-database.md).
  audit: ["events/durability/audit.ts"],
  idempotency: ["events/durability/idempotency.ts"],
  outbox: ["events", "execution/release.ts", "resilience/backoff.ts"],
  jobs: ["execution", ...AUTHORITY],
  schedules: ["execution", ...AUTHORITY],
  workflow: ["workflow", ...AUTHORITY, "execution/authorityGapCheck.ts", "execution/release.ts", "execution/types.ts", "events/durability/audit.ts", "events/durability/auditRedaction.ts", "resilience/backoff.ts"],
  sequence: ["sequence"],
  temporal: ["temporal"],
  storage: ["storage", "object-store"],
  notifications: ["notifications", "security/durableExecutionAuthority.ts", "live/liveMessage.ts", "live/liveTopic.ts", "events/eventVersion.ts", "events/durability/outbox.ts", "operation/frameworkCommands.ts", "operation/operationEffect.ts", "persistence/atomicBatchCommands.ts"],
  webhooks: ["webhooks", ...OPERATION, "execution/retryPolicy.ts", "execution/types.ts", "governance/holds.ts"],
  "machine-identity": ["machine-identity", ...OPERATION],
  approval: ["approval", ...OPERATION, "encryption/declaration.ts"],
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
    .filter((file) => !SHARED_FILES.includes(file) && ![...SHARED, ...allowed].includes(file.split("/")[0]) && !allowed.includes(file))
    .map((file) => `the ${name} bundle contains ${file}, which belongs to another domain`)
}
