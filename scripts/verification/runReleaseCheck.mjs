/**
 * The release check: `npm run verify:release`.
 *
 * Runs the whole suite on all three databases (PostgreSQL, MySQL, D1), the
 * differential suites at release volume with a seed derived from the run ID,
 * and the crash failpoints with 20 repetitions, then re-reads the evidence the
 * suites recorded and refuses (non-zero exit) unless all of it is present,
 * fresh, complete and taken over the sources as they are now.
 *
 * Nothing here is committed. The summary goes to `.release-check/<run ID>/`
 * (git-ignored); keep that directory with the release as a CI artifact or a
 * release attachment. The suites write their raw evidence to
 * `artifacts/framework-conformance/<run ID>/release/` (also git-ignored).
 *
 * Environment: FRAMEWORK_TEST_PG_URL and FRAMEWORK_TEST_MYSQL_URL are required.
 * FRAMEWORK_CONFORMANCE_RUN_ID names the run (default release-<timestamp>).
 * FRAMEWORK_RELEASE_SOAK=1 adds the 30-minute soak on every database.
 *
 * Parallel form (.github/workflows/release-check.yml). Both options are unset in the plain local run, which is unchanged:
 * - RELEASE_CHECK_DATABASE=d1|pg|mysql runs one database's share (its integration, conformance, race and crash suites,
 *   its differential suites, and the soak when FRAMEWORK_RELEASE_SOAK=1) and records it as a shard. d1 also carries the
 *   database-free work: lint, build, verify, unit tests, core coverage, and the core and HTTP-fuzz differential suites.
 *   FRAMEWORK_CONFORMANCE_RUN_ID is required (every share must use the same run ID); only that database's URL is.
 * - RELEASE_CHECK_SUMMARIZE_ONLY=<dir> runs no suite: <dir> holds the shards' downloaded `.release-check/<run ID>/` and
 *   `artifacts/framework-conformance/<run ID>/`. It merges the differential shares, runs the same validation as above
 *   (all three databases' guarantee, crash and differential evidence, lockstep versions) and requires this checkout's
 *   source digest to equal the digest every shard recorded. FRAMEWORK_CONFORMANCE_RUN_ID is required; no URL is.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { access, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { DIFFERENTIAL_ARTIFACT, DIFFERENTIAL_PARTIAL_PREFIX, DIFFERENTIAL_PHASE, loadAndValidateDifferentialEvidence, mergeDifferentialArtifacts, readDifferentialBaseline } from "./differentialSupport.mjs"
import { FRAMEWORK_PACKAGE_DIRECTORIES, lockstepViolations } from "./frameworkVersionPolicy.mjs"

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const adapters = ["pg", "mysql", "d1"]
const excludedDirectories = new Set(["node_modules", "dist", "coverage", "artifacts", ".release-check", ".git"])
const sourceRoots = ["packages/core", "packages/adapters", "packages/testing", "scripts/verification"]
const sourceFiles = ["package.json", "package-lock.json", "docs/governance/public-api-manifest.json"]
// Temporal, sequence and semantic-batch properties are conformance checks, not core guarantee ids, so they live under `checks` in the evidence.
const requiredChecks = ["temporal.atomicAppend", "temporal.monotonicRevision", "sequence.atomicGapless", "batch.semanticAtomic"]
const crashRepetitions = 20
const crashFailpoints = 6
const shardDatabase = process.env.RELEASE_CHECK_DATABASE?.trim() || undefined
const summarizeOnly = process.env.RELEASE_CHECK_SUMMARIZE_ONLY?.trim() || undefined

function fail(message) {
  throw new Error(`Release check refused: ${message}`)
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"))
  } catch (error) {
    fail(`cannot read valid JSON evidence at ${relative(repositoryRoot, path)} (${error.message})`)
  }
}

async function filesUnder(path) {
  const result = []
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (excludedDirectories.has(entry.name)) continue
    const child = join(path, entry.name)
    if (entry.isDirectory()) result.push(...await filesUnder(child))
    else if (entry.isFile() && !entry.name.endsWith(".tsbuildinfo")) result.push(child)
  }
  return result
}

async function sourceSnapshot() {
  const paths = sourceFiles.map(path => resolve(repositoryRoot, path))
  for (const root of sourceRoots) paths.push(...await filesUnder(resolve(repositoryRoot, root)))
  const digest = createHash("sha256")
  let fileCount = 0
  for (const path of [...new Set(paths)].sort((a, b) => a.localeCompare(b))) {
    digest.update(relative(repositoryRoot, path).replaceAll("\\", "/")).update("\0").update(await readFile(path)).update("\0")
    fileCount += 1
  }
  return { sha256: digest.digest("hex"), fileCount }
}

function validateProvenRecord(record, adapter, startedAt, kind) {
  if (!Number.isInteger(record.assertions) || record.assertions < 1) fail(`${adapter} ${kind} record has no measured assertions`)
  if (!Array.isArray(record.tests) || record.tests.length !== record.assertions) fail(`${adapter} ${kind} record does not list the tests it counted`)
  const recordedAt = Date.parse(record.recordedAt)
  if (!Number.isFinite(recordedAt)) fail(`${adapter} ${kind} record has no valid timestamp`)
  if (recordedAt + 1000 < startedAt) fail(`${adapter} ${kind} evidence predates this release check`)
}

function validateGuarantees(value, adapter, runId, startedAt) {
  if (value.schemaVersion !== 1 || value.runId !== runId || value.adapter !== adapter) {
    fail(`${adapter} guarantee evidence has the wrong schema, run ID, or adapter`)
  }
  if (!Array.isArray(value.records) || value.records.length === 0) fail(`${adapter} has no guarantee records`)
  // The certificate states where the suite ran, so evidence without it cannot become a certificate.
  for (const field of ["runtime", "runtimeVersion", "databaseEngine", "databaseVersion"]) {
    if (typeof value.environment?.[field] !== "string" || value.environment[field].trim() === "") fail(`${adapter} guarantee evidence has no environment.${field}`)
  }
  for (const record of value.records) {
    if (record.adapter !== adapter || record.status !== "proven" || !record.guaranteeId || !record.sourceDigest) {
      fail(`${adapter} contains an invalid or unproven guarantee record`)
    }
    validateProvenRecord(record, adapter, startedAt, "guarantee")
  }
  const ids = new Set(value.records.map(record => record.guaranteeId))
  if (!Array.isArray(value.checks)) fail(`${adapter} guarantee evidence has no checks list`)
  for (const check of value.checks) {
    if (!check.checkId || check.adapter !== adapter || check.status !== "proven" || !check.sourceDigest) {
      fail(`${adapter} contains an invalid or unproven check record`)
    }
    validateProvenRecord(check, adapter, startedAt, "check")
  }
  const checkIds = new Set(value.checks.map(check => check.checkId))
  for (const required of requiredChecks) {
    if (!checkIds.has(required)) fail(`${adapter} guarantee evidence is missing check ${required}`)
  }
  for (const id of ids) {
    if (checkIds.has(id)) fail(`${adapter} evidence lists ${id} as both a guarantee and a check`)
  }
}

function validateCrash(value, adapter, runId, startedAt) {
  if (value.schemaVersion !== 1 || value.runId !== runId || value.adapter !== adapter) {
    fail(`${adapter} crash evidence has the wrong schema, run ID, or adapter`)
  }
  if (value.status !== "proven" || value.processIsolation !== true || value.freshVerifier !== true) {
    fail(`${adapter} crash evidence is not proven with isolated fresh verifiers`)
  }
  if (!Number.isInteger(value.repetitions) || value.repetitions < crashRepetitions || value.requiredRepetitions !== crashRepetitions) {
    fail(`${adapter} crash evidence does not meet the ${crashRepetitions}-repetition floor`)
  }
  if (!Array.isArray(value.failpoints) || value.failpoints.length !== crashFailpoints) fail(`${adapter} must prove exactly ${crashFailpoints} crash failpoints`)
  const names = new Set()
  for (const point of value.failpoints) {
    if (!point.name || names.has(point.name) || point.status !== "proven" || point.partialCommitViolations !== 0) {
      fail(`${adapter} has duplicate, invalid, unproven, or partially committed crash evidence`)
    }
    names.add(point.name)
  }
  const recordedAt = Date.parse(value.recordedAt)
  if (!Number.isFinite(recordedAt)) fail(`${adapter} crash evidence has no valid timestamp`)
  if (recordedAt + 1000 < startedAt) fail(`${adapter} crash evidence predates this release check`)
}

async function validateFreshness(path, startedAt) {
  if (startedAt !== undefined && (await stat(path)).mtimeMs + 1000 < startedAt) fail(`${relative(repositoryRoot, path)} predates this release check`)
}

if (shardDatabase && summarizeOnly) fail("RELEASE_CHECK_DATABASE and RELEASE_CHECK_SUMMARIZE_ONLY cannot be combined")
if (shardDatabase && !adapters.includes(shardDatabase)) fail(`RELEASE_CHECK_DATABASE must be one of ${adapters.join(", ")}`)
if ((shardDatabase || summarizeOnly) && !process.env.FRAMEWORK_CONFORMANCE_RUN_ID?.trim()) fail("FRAMEWORK_CONFORMANCE_RUN_ID is required so that every share of the release check uses the same run ID")
const requiredUrls = shardDatabase ? { pg: ["FRAMEWORK_TEST_PG_URL"], mysql: ["FRAMEWORK_TEST_MYSQL_URL"], d1: [] }[shardDatabase] : summarizeOnly ? [] : ["FRAMEWORK_TEST_PG_URL", "FRAMEWORK_TEST_MYSQL_URL"]
for (const name of requiredUrls) {
  if (!process.env[name]?.trim()) fail(`${name} is required`)
}
const generatedRunId = `release-${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}`
const runId = process.env.FRAMEWORK_CONFORMANCE_RUN_ID?.trim() || generatedRunId
if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) fail("FRAMEWORK_CONFORMANCE_RUN_ID contains unsafe path characters")
// Where the evidence lives: this checkout, or (summary of a parallel run) the directory the shards were downloaded into.
const dataRoot = summarizeOnly ? resolve(summarizeOnly) : repositoryRoot
const outputDirectory = resolve(dataRoot, ".release-check", runId)
const evidenceDirectory = resolve(dataRoot, "artifacts/framework-conformance", runId, "release")
for (const directory of summarizeOnly ? [] : [outputDirectory, resolve(repositoryRoot, "artifacts/framework-conformance", runId)]) {
  try {
    await access(directory)
    fail(`run directory already exists: ${relative(repositoryRoot, directory)}`)
  } catch (error) {
    if (error.message.startsWith("Release check refused:")) throw error
    if (error.code !== "ENOENT") throw error
  }
}

const startedAtText = new Date().toISOString()
const startedAt = Date.parse(startedAtText)
const sourceBefore = await sourceSnapshot()
// The release explores cases chosen by its own run ID: never inherit a fixed
// seed, a single-case replay, a volume override, or a report directory.
const inherited = { ...process.env }
for (const name of ["DIFFERENTIAL_SEED", "DIFFERENTIAL_RUN", "DIFFERENTIAL_SCALE", "DIFFERENTIAL_REPORT_DIR", "DIFFERENTIAL_SUITES"]) delete inherited[name]
const env = {
  ...inherited,
  FRAMEWORK_CONFORMANCE_RUN_ID: runId,
  FRAMEWORK_CONFORMANCE_PHASE: "release",
  FRAMEWORK_RELEASE_STARTED_AT: startedAtText,
}

function npm(args, additions = {}) {
  execFileSync("npm", args, { cwd: repositoryRoot, stdio: "inherit", env: { ...env, ...additions }, shell: process.platform === "win32" })
}

function runShare(database) {
  const needs = name => database === undefined || database === name
  console.log(`Starting release check ${runId}${database ? ` (share: ${database})` : ""}`)
  if (database === undefined || database === "d1") {
    for (const script of ["lint", "build", "verify", "verify:isolation", "test"]) npm(["run", script])
    npm(["run", "test:coverage", "-w", "@xonava/core"])
  }
  // D1 first (no external service), then PostgreSQL and MySQL.
  for (const adapter of ["d1", "pg", "mysql"].filter(needs)) {
    for (const kind of ["integration", "conformance", "race", "scale"]) npm(["run", `test:${kind}:${adapter}`, "-w", "@xonava/testing"])
  }
  // The D1 stores on libSQL. These runs record under a phase of their own and are not certificate evidence.
  if (needs("d1")) for (const kind of ["integration", "conformance", "race", "scale", "crash"]) npm(["run", `test:${kind}:libsql`, "-w", "@xonava/testing"])
  // Performance against the latest published release, on the PostgreSQL server of this share: fails only on a clear slowdown that a
  // second measurement repeats (docs/performance/README.md says how to accept an intended one). Costs about two minutes.
  if (needs("pg")) {
    mkdirSync(outputDirectory, { recursive: true })
    execFileSync(process.execPath, ["scripts/benchmarks/compareReleases.mjs", "--gate", "--json", join(outputDirectory, "benchmark-vs-latest.json"), "--markdown", join(outputDirectory, "benchmark-vs-latest.md")], { cwd: repositoryRoot, stdio: "inherit", env })
  }
  // Differential/property suites at release volume with a run-derived seed.
  if (database === undefined) npm(["run", "verify:differentials"])
  else npm(["run", "verify:differentials"], { DIFFERENTIAL_SUITES: (database === "d1" ? ["core", "http-fuzz", "d1"] : [database]).join(",") })
  for (const adapter of adapters.filter(needs)) npm(["run", `test:crash:${adapter}`, "-w", "@xonava/testing"], { FRAMEWORK_CRASH_REPETITIONS: String(crashRepetitions) })
  // Optional 1.0.0 quality gate: the 30-minute soak (SOAK_MINUTES, default 30) on D1, PostgreSQL and MySQL. It adds about
  // 1.5 hours, so it only runs when FRAMEWORK_RELEASE_SOAK=1. Its output goes to <evidence>/../soak/ and is not part of the summary.
  if (process.env.FRAMEWORK_RELEASE_SOAK === "1") npm(["run", "soak"], { FRAMEWORK_CONFORMANCE_PHASE: "soak", ...(database ? { SOAK_ADAPTERS: database } : {}) })
  else console.log("Soak skipped (set FRAMEWORK_RELEASE_SOAK=1 to run the 30-minute soak as part of the release check)")
}

const hashFile = async path => createHash("sha256").update(await readFile(path)).digest("hex")
const posixRelative = (base, path) => relative(base, path).replaceAll("\\", "/")

// The summary step runs after the shares: their evidence is fresh relative to each share's own start, not the summary's.
const shareStartedAt = new Map()
const evidenceSince = adapter => (summarizeOnly ? shareStartedAt.get(adapter) : startedAt)

if (summarizeOnly) {
  // Merge the shards' differential shares into the one artifact the validation below reads.
  const differentialDirectory = join(outputDirectory, DIFFERENTIAL_PHASE)
  const shareFiles = (await readdir(differentialDirectory).catch(() => [])).filter(name => name.startsWith(DIFFERENTIAL_PARTIAL_PREFIX)).sort()
  if (shareFiles.length === 0) fail(`no differential shares under ${posixRelative(dataRoot, differentialDirectory)}`)
  const merged = mergeDifferentialArtifacts(await Promise.all(shareFiles.map(name => readJson(join(differentialDirectory, name)))), await readDifferentialBaseline(repositoryRoot))
  await writeFile(join(differentialDirectory, DIFFERENTIAL_ARTIFACT), `${JSON.stringify(merged, null, 2)}\n`, "utf8")
  // Every database must have recorded its share, over the sources this checkout holds.
  for (const adapter of adapters) {
    const shard = await readJson(join(outputDirectory, "shards", `${adapter}.json`))
    if (shard.runId !== runId || shard.database !== adapter || shard.status !== "passed") fail(`${adapter} share is missing, for another run, or not passed`)
    if (shard.source?.sha256 !== sourceBefore.sha256) fail(`${adapter} share was taken over different sources than this checkout`)
    const shardStartedAt = Date.parse(shard.startedAt)
    if (!Number.isFinite(shardStartedAt) || shardStartedAt > startedAt) fail(`${adapter} share has no valid start time before this summary`)
    shareStartedAt.set(adapter, shardStartedAt)
  }
} else if (shardDatabase) {
  runShare(shardDatabase)
} else {
  runShare(undefined)
}

// Re-read what the suites recorded; fail closed on anything missing, stale or incomplete.
const evidence = []
let differential
if (shardDatabase) {
  // A share holds only its own differential suites; the summary step merges and fully validates them.
  const shareFiles = (await readdir(join(outputDirectory, DIFFERENTIAL_PHASE)).catch(() => [])).filter(name => name.startsWith(DIFFERENTIAL_PARTIAL_PREFIX))
  if (shareFiles.length !== 1) fail(`${shardDatabase} share must record exactly one differential share, found ${shareFiles.length}`)
  await validateFreshness(join(outputDirectory, DIFFERENTIAL_PHASE, shareFiles[0]), startedAt)
} else {
  try {
    differential = await loadAndValidateDifferentialEvidence({ repositoryRoot, artifactRoot: resolve(dataRoot, ".release-check"), runId, startedAt: summarizeOnly ? undefined : startedAt })
  } catch (error) {
    fail(error.message)
  }
  evidence.push({ adapter: "core", kind: "differentials", path: posixRelative(dataRoot, differential.path), sha256: differential.sha256 })
}
for (const adapter of shardDatabase ? [shardDatabase] : adapters) {
  const guaranteePath = join(evidenceDirectory, `${adapter}-guarantees.json`)
  const crashPath = join(evidenceDirectory, `${adapter}-crash-replay.json`)
  await validateFreshness(guaranteePath, evidenceSince(adapter))
  await validateFreshness(crashPath, evidenceSince(adapter))
  validateGuarantees(await readJson(guaranteePath), adapter, runId, evidenceSince(adapter))
  validateCrash(await readJson(crashPath), adapter, runId, evidenceSince(adapter))
  for (const [kind, path] of [["guarantees", guaranteePath], ["crash-replay", crashPath]]) {
    evidence.push({ adapter, kind, path: posixRelative(dataRoot, path), sha256: await hashFile(path) })
  }
}

const packageManifests = []
for (const packageDirectory of FRAMEWORK_PACKAGE_DIRECTORIES) packageManifests.push(await readJson(resolve(repositoryRoot, packageDirectory, "package.json")))
const versionViolations = lockstepViolations(packageManifests)
if (versionViolations.length > 0) fail(`framework packages are not in lockstep: ${versionViolations.join("; ")}`)
const sourceAfter = await sourceSnapshot()
if (sourceAfter.sha256 !== sourceBefore.sha256) fail("sources changed while the release check was running")

if (shardDatabase) {
  await mkdir(join(outputDirectory, "shards"), { recursive: true })
  const shard = { status: "passed", runId, database: shardDatabase, startedAt: startedAtText, finishedAt: new Date().toISOString(), soak: process.env.FRAMEWORK_RELEASE_SOAK === "1", source: sourceAfter }
  await writeFile(join(outputDirectory, "shards", `${shardDatabase}.json`), `${JSON.stringify(shard, null, 2)}\n`, "utf8")
  console.log(`Release check share ${shardDatabase} passed for ${runId}. Upload .release-check/${runId} and artifacts/framework-conformance/${runId}; the summary step validates all three shares.`)
  process.exit(0)
}

const summary = {
  status: "passed",
  runId,
  frameworkVersion: packageManifests[0].version,
  startedAt: startedAtText,
  finishedAt: new Date().toISOString(),
  packages: packageManifests.map(manifest => ({ name: manifest.name, version: manifest.version })),
  source: sourceAfter,
  lockfileSha256: await hashFile(resolve(repositoryRoot, "package-lock.json")),
  providers: ["PostgreSQL", "MySQL", "D1 (Miniflare)"],
  evidence,
  differential: {
    seed: differential.artifact.seed,
    seedSource: differential.artifact.seedSource,
    scales: differential.artifact.scales,
    properties: differential.artifact.totals.properties,
    cases: differential.artifact.totals.cases,
  },
}
await mkdir(outputDirectory, { recursive: true })
await writeFile(join(outputDirectory, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8")
// The certificate sets for the built-in adapters: one per adapter, from this run's proven evidence only. Refuses the whole run on any gap.
const { emitCertificateSets } = await import("../certification/emitCertificateSets.mjs")
const certificates = await emitCertificateSets({ repositoryRoot, dataRoot, release: summary, outputDirectory })
for (const set of certificates.sets) console.log(`Certificate pin ${set.adapter} (${set.packageName}, ${set.certificates} certifications): ${set.pinnedSha256}`)
console.log(`Certificate sets in packages/adapters/dist/certificates; pins in ${relative(repositoryRoot, certificates.digestsPath)}.`)
console.log(`Release check passed for ${runId} (version ${summary.frameworkVersion}, ${summary.differential.properties} differential properties, seed ${summary.differential.seed}).`)
console.log(`Summary: ${relative(repositoryRoot, join(outputDirectory, "summary.json"))}. Keep .release-check/${runId} and artifacts/framework-conformance/${runId} with the release.`)
