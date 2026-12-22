#!/usr/bin/env node
/**
 * Compares two releases of the framework (the baseline, by default the latest on npm, and the candidate, by default this workspace)
 * on the hot paths, against the same PostgreSQL server on the same machine, and prints a table. Reports by default; with `--gate`
 * (the release check) it exits 1 on a clear, repeatable slowdown.
 *
 *   FRAMEWORK_TEST_PG_URL=postgres://... node scripts/benchmarks/compareReleases.mjs
 *     [--baseline <version|workspace>]   default: the latest @xonava/core on npm
 *     [--candidate <version|workspace>]  default: workspace. Comparing a version with itself should print ratios near 1.00
 *     [--rows 50000] [--rounds 9] [--max-spread 0.2] [--tolerance 0.05]
 *     [--gate [--limit 0.25]] [--json out.json] [--markdown out.md]
 *
 * How the numbers are made trustworthy:
 * - Each side runs in its own process (its own installed packages and shipped migrations) and stays up for the whole run. The sides are
 *   timed in turn, never at the same time, and the order alternates every round (A B, B A, A B ...), so drift on the machine lands on both.
 * - Every round first resets both sides to identical, deterministic data (fingerprints are compared), warms up, then takes the median of
 *   many calls per operation. One extra warm-up round per side is thrown away.
 * - The result per operation is the MEDIAN of the per-round ratios candidate / baseline with the interquartile spread. If the spread is
 *   wider than --max-spread, or fewer than 7 rounds produced a number, the row says "inconclusive" and no ratio is claimed.
 * - The release check (--gate) blocks only when the first quartile of the ratios is beyond --limit, and only after the flagged
 *   operations measured again the same way (a fresh, repeated measurement). docs/performance/accepted-regressions.json is how an
 *   intended slowdown is accepted; see docs/performance/README.md.
 *
 * Needs the workspace built (`npm run build`) and network access to the npm registry for a published side.
 */
import { execFileSync } from "node:child_process"
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { cpus, loadavg, platform, release, tmpdir, totalmem } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { DEFAULTS, compareRounds, gateRows } from "../verification/releaseComparison.mjs"
import { OPERATIONS } from "./operations.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const repository = resolve(here, "../..")
const argument = (name, fallback) => { const index = process.argv.indexOf(`--${name}`); return index === -1 ? fallback : process.argv[index + 1] }
const flag = (name) => process.argv.includes(`--${name}`)
const numberArgument = (name, fallback) => { const value = Number(argument(name, fallback)); if (!Number.isFinite(value) || value <= 0) { console.error(`--${name} must be a positive number`); process.exit(2) } return value }
const rows = numberArgument("rows", 50000)
const rounds = Math.round(numberArgument("rounds", DEFAULTS.rounds))
const options = { maxSpread: numberArgument("max-spread", DEFAULTS.maxSpread), tolerance: numberArgument("tolerance", DEFAULTS.tolerance), minRounds: Math.min(DEFAULTS.minRounds, rounds) }
const limit = numberArgument("limit", DEFAULTS.limit)
const gate = flag("gate")
const url = process.env.FRAMEWORK_TEST_PG_URL
if (!url) { console.error("compareReleases needs FRAMEWORK_TEST_PG_URL"); process.exit(2) }

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"))
const workspaceVersion = readJson(join(repository, "packages/core/package.json")).version
const registry = "https://registry.npmjs.org"
const latestPublished = () => execFileSync("npm", ["view", "@xonava/core", "version", `--registry=${registry}`], { encoding: "utf8" }).trim()
const resolveSide = (value) => (value === "workspace" ? { label: "workspace", version: workspaceVersion } : { label: value, version: value })
const baseline = resolveSide(argument("baseline", latestPublished()))
const candidate = resolveSide(argument("candidate", "workspace"))
if (!/^(workspace|\d+\.\d+\.\d+(-[\w.]+)?)$/.test(baseline.label) || !/^(workspace|\d+\.\d+\.\d+(-[\w.]+)?)$/.test(candidate.label)) { console.error("--baseline and --candidate take a published version such as 0.9.0, or \"workspace\""); process.exit(2) }

const drizzleVersion = readJson(join(repository, "node_modules/drizzle-orm/package.json")).version
const pgVersion = readJson(join(repository, "node_modules/pg/package.json")).version
const installs = new Map()
function rootFor(side) {
  if (side.label === "workspace") return repository
  if (!installs.has(side.version)) {
    const directory = mkdtempSync(join(tmpdir(), `xonava-${side.version}-`))
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "baseline", private: true, type: "module" }))
    console.log(`Installing @xonava/core@${side.version} and @xonava/adapters@${side.version} into ${directory}`)
    execFileSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", `--registry=${registry}`, `@xonava/core@${side.version}`, `@xonava/adapters@${side.version}`, `drizzle-orm@${drizzleVersion}`, `pg@${pgVersion}`], { cwd: directory, stdio: "inherit" })
    installs.set(side.version, directory)
  }
  return installs.get(side.version)
}

/** A worker process with a request/reply line protocol (see compareReleases.worker.mjs). */
function startWorker(side, schemaLabel) {
  const child = spawn(process.execPath, [join(here, "compareReleases.worker.mjs"), rootFor(side), schemaLabel, String(rows)], { env: { ...process.env, FRAMEWORK_TEST_PG_URL: url }, stdio: ["pipe", "pipe", "inherit"] })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const exited = new Promise((_, reject) => child.once("exit", (code) => reject(new Error(`${side.label} worker exited with code ${code}`))))
  const next = async () => { const { value, done } = await Promise.race([lines.next(), exited]); if (done) throw new Error(`${side.label} worker closed its output`); return JSON.parse(value) }
  return {
    ready: next,
    async round(operations) { child.stdin.write(`${JSON.stringify({ cmd: "round", operations })}\n`); const reply = await next(); if (!reply.ok) throw new Error(`${side.label}: ${reply.error}`); return reply },
    async close() { child.stdin.write(`${JSON.stringify({ cmd: "close" })}\n`); child.stdin.end(); await new Promise((resolveExit) => child.once("exit", resolveExit)) },
  }
}

/** Runs `count` paired rounds (after one discarded warm-up round per side) over `operations` (all when undefined). */
async function measure(count, operations) {
  // One side at a time: both create and drop schemas on the same database, and concurrent DDL can fail with a catalog race.
  const a = startWorker(baseline, "a")
  const readyA = await a.ready()
  const b = startWorker(candidate, "b")
  const readyB = await b.ready()
  const server = readyA.server
  const data = new Set()
  const take = async (worker, only) => { const reply = await worker.round(only); data.add(reply.data); return { report: reply.report, answers: reply.answers ?? {} } }
  await take(a, operations)
  await take(b, operations)
  const paired = []
  for (let n = 0; n < count; n += 1) {
    const first = n % 2 === 0 ? ["baseline", "candidate"] : ["candidate", "baseline"]
    const taken = {}
    for (const side of first) taken[side] = await take(side === "baseline" ? a : b, operations)
    // A request the two releases answer differently is not the same request: the row is not comparable, whatever its timing says.
    const pair = { baseline: { ...taken.baseline.report }, candidate: { ...taken.candidate.report } }
    for (const [name, digest] of Object.entries(taken.baseline.answers)) {
      if (digest !== taken.candidate.answers[name]) pair.baseline[name] = pair.candidate[name] = "error: the two releases answered this request differently"
    }
    paired.push(pair)
  }
  await a.close()
  await b.close()
  if (data.size !== 1 || readyA.server !== readyB.server) throw new Error(`the two sides did not start every round from the same data: ${[...data].join(" | ")}`)
  return { server, data: [...data][0], paired }
}

const machine = () => ({
  cpu: `${cpus()[0]?.model.trim() ?? "unknown"} x${cpus().length}`,
  memoryGiB: Math.round(totalmem() / 2 ** 30),
  os: `${platform()} ${release()}`,
  node: process.version,
  loadAverageAtStart: loadavg().map((value) => Number(value.toFixed(2))),
})
const startedMachine = machine()
const started = new Date().toISOString()
let { server, data, paired } = await measure(rounds)
let rowsOut = compareRounds(paired, options)

const accepted = gate ? readJson(join(repository, "docs/performance/accepted-regressions.json")) : []
let remeasured
if (gate) {
  const flagged = gateRows(rowsOut, { baselineVersion: baseline.version, accepted, limit }).blocking.map((row) => row.operation)
  if (flagged.length > 0) {
    console.log(`Slower than the limit in a first measurement: ${flagged.join("; ")}. Measuring those again before deciding.`)
    const again = await measure(rounds, flagged)
    remeasured = compareRounds(again.paired, options)
  }
}
const finished = new Date().toISOString()

const pct = (ratio) => `${((ratio - 1) * 100).toFixed(0).replace(/^(\d)/, "+$1")}%`
const fixed = (value) => (Number.isFinite(value) ? value.toFixed(3) : "-")
function describe(row) {
  if (row.verdict === "not comparable") return { result: "not comparable", detail: row.reason }
  if (row.verdict === "inconclusive") return { result: "inconclusive", detail: row.reason }
  return { result: `${row.median.toFixed(2)}x`, detail: `${row.verdict}; middle half ${row.q1.toFixed(2)}x to ${row.q3.toFixed(2)}x (${pct(row.median)})` }
}
const table = rowsOut.map((row) => ({ operation: row.operation, "baseline ms/op": fixed(row.baselineMs), "candidate ms/op": fixed(row.candidateMs), "candidate / baseline": describe(row).result, detail: describe(row).detail }))
console.log(`\nBaseline ${baseline.label === "workspace" ? `workspace ${workspaceVersion}` : baseline.version}, candidate ${candidate.label === "workspace" ? `workspace ${workspaceVersion}` : candidate.version}. ${rounds} paired rounds (alternating order), ${rows} seeded rows per table, ${server.split(",")[0]}, ${startedMachine.cpu}, node ${process.version}, load ${startedMachine.loadAverageAtStart.join(" ")}\n`)
console.table(table)

const result = { baseline, candidate, rows, rounds, options, started, finished, server, dataFingerprint: data, machine: { ...startedMachine, loadAverageAtEnd: loadavg().map((value) => Number(value.toFixed(2))) }, results: rowsOut, rawRounds: paired }
let blocked = []
if (gate) {
  const first = gateRows(rowsOut, { baselineVersion: baseline.version, accepted, limit })
  const second = remeasured ? gateRows(remeasured, { baselineVersion: baseline.version, accepted, limit }) : { blocking: [] }
  const repeated = new Set(second.blocking.map((row) => row.operation))
  blocked = first.blocking.filter((row) => repeated.has(row.operation)).map((row) => ({ ...row, repeated: second.blocking.find((item) => item.operation === row.operation) }))
  result.gate = { limit, accepted: first.accepted.map((row) => row.operation), inconclusive: first.inconclusive.map((row) => row.operation), notRepeated: first.blocking.filter((row) => !repeated.has(row.operation)).map((row) => row.operation), blocked: blocked.map((row) => row.operation) }
  for (const row of first.accepted) console.log(`Accepted slowdown: ${row.operation} ${row.median.toFixed(2)}x (limit ${row.accepted.maxRatio}x): ${row.accepted.reason}`)
  for (const row of first.inconclusive) console.log(`Inconclusive, not gated: ${row.operation} (${row.reason})`)
  for (const operation of result.gate.notRepeated) console.log(`Not repeated, not gated: ${operation} was slower once and not on the second measurement`)
}
const json = argument("json", undefined)
if (json) writeFileSync(json, JSON.stringify(result, null, 2))
const markdown = argument("markdown", undefined)
if (markdown) writeFileSync(markdown, renderMarkdown(result))
if (blocked.length > 0) {
  console.error(`\nRelease check refused: a clear, repeated slowdown of more than ${(limit * 100).toFixed(0)}% against ${baseline.version}:`)
  for (const row of blocked) console.error(`  - ${row.operation}: ${row.median.toFixed(2)}x then ${row.repeated.median.toFixed(2)}x${row.exceeds ? ` (accepted only up to ${row.exceeds}x)` : ""}`)
  console.error("Fix: find the cause. If the slowdown is intended, add an entry to docs/performance/accepted-regressions.json (see docs/performance/README.md).")
  process.exit(1)
}

function renderMarkdown(data) {
  const name = (side) => (side.label === "workspace" ? `workspace ${workspaceVersion}` : side.version)
  const lines = [`| Operation | ${name(data.baseline)} ms/op | ${name(data.candidate)} ms/op | Ratio (candidate / baseline) | Middle half of rounds | Verdict |`, "| --- | ---: | ---: | ---: | ---: | --- |"]
  for (const row of data.results) {
    const text = describe(row)
    const middle = Number.isFinite(row.q1) ? `${row.q1.toFixed(2)}x to ${row.q3.toFixed(2)}x` : "-"
    lines.push(`| ${row.operation} | ${fixed(row.baselineMs)} | ${fixed(row.candidateMs)} | ${row.verdict === "inconclusive" || row.verdict === "not comparable" ? "-" : text.result} | ${middle} | ${row.verdict === "inconclusive" || row.verdict === "not comparable" ? `**inconclusive**: ${row.reason}` : row.verdict} |`)
  }
  return `${lines.join("\n")}\n`
}
