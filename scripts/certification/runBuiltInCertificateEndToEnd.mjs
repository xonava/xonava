/**
 * One built-in adapter's certificate, end to end: `npm run test:certificate -- <pg|mysql|d1>` (or `test:certificate:pg` etc.).
 *   1. runs that adapter's conformance suite under a fresh run ID, which writes its proven evidence;
 *   2. emits its certificate set from that evidence with the emitter the release check uses, and prints the pin;
 *   3. runs the end-to-end test, which loads the shipped set and verifies it against the pin and the built adapter's build id.
 *
 * This is one adapter, not a release: the release check runs all three databases and writes the release summary. Here the
 * emitter gets a release descriptor built from this one run's evidence (its hash included), so the test runs the same
 * verification a release does. Requires the database URL for the adapter (FRAMEWORK_TEST_PG_URL or FRAMEWORK_TEST_MYSQL_URL;
 * D1 runs on Miniflare) and built core and adapters packages. A dirty checkout is accepted here and only here.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { ADAPTER_KEYS } from "./adapterProfiles.mjs"
import { emitCertificateSets } from "./emitCertificateSets.mjs"

const adapter = process.argv[2]
if (!ADAPTER_KEYS.includes(adapter)) throw new Error(`usage: runBuiltInCertificateEndToEnd.mjs <${ADAPTER_KEYS.join("|")}>`)
const requiredUrl = { pg: "FRAMEWORK_TEST_PG_URL", mysql: "FRAMEWORK_TEST_MYSQL_URL", d1: undefined }[adapter]
if (requiredUrl && !process.env[requiredUrl]?.trim()) throw new Error(`${requiredUrl} is required for the ${adapter} certificate`)

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const testing = resolve(repositoryRoot, "packages/testing")
const runId = `e2e-${adapter}-${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}`
const env = { ...process.env, FRAMEWORK_CONFORMANCE_RUN_ID: runId, FRAMEWORK_CONFORMANCE_PHASE: "release" }

// 1. The conformance suite. A failed or incomplete suite throws here and nothing is emitted.
execFileSync("npm", ["run", `test:conformance:${adapter}`, "-w", "@xonava/testing"], { cwd: repositoryRoot, env, stdio: "inherit" })

// 2. The emitter, given this run's evidence as a release descriptor would list it.
const evidencePath = `artifacts/framework-conformance/${runId}/release/${adapter}-guarantees.json`
const sha256 = createHash("sha256").update(await readFile(resolve(repositoryRoot, evidencePath))).digest("hex")
const frameworkVersion = JSON.parse(await readFile(resolve(repositoryRoot, "packages/adapters/package.json"), "utf8")).version
const release = { status: "passed", runId, frameworkVersion, evidence: [{ adapter, kind: "guarantees", path: evidencePath, sha256 }] }
const result = await emitCertificateSets({ repositoryRoot, dataRoot: repositoryRoot, release, adapters: [adapter], allowDirtySources: true })
for (const set of result.sets) console.log(`certificate pin ${set.adapter} (${set.packageName}, ${set.certificates} certifications): ${set.pinnedSha256}`)

// 3. The end-to-end test reads the shipped set, the built adapter's build id, and the pin file this run wrote.
execFileSync("npx", ["vitest", "run", "--config", "vitest.integration.config.ts", "integration/certification/builtInCertificate.integration.test.ts"], {
  cwd: testing,
  env: { ...env, FRAMEWORK_CERTIFICATE_E2E: "1", FRAMEWORK_CERTIFICATE_E2E_ADAPTER: adapter, FRAMEWORK_CERTIFICATE_E2E_RUN_ID: runId },
  stdio: "inherit",
})
