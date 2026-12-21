#!/usr/bin/env node
/**
 * Compares a published release of the framework (default 0.8.3) with this workspace on the hot paths 0.9 changed, against the same
 * PostgreSQL server on the same machine, and prints a table. It reports; it never fails on a slowdown (the gated benchmarks are
 * `npm run bench`). Each side runs `compareReleases.worker.mjs` in its own process with its own shipped migrations and its own
 * copy of the dependencies, so nothing is shared but the data and the server.
 *
 *   FRAMEWORK_TEST_PG_URL=postgres://... node scripts/benchmarks/compareReleases.mjs [--baseline 0.8.3] [--rows 50000] [--runs 3] [--json out.json]
 *
 * Needs the workspace built (`npm run build`) and network access to the npm registry for the baseline release.
 */
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const argument = (name, fallback) => { const index = process.argv.indexOf(`--${name}`); return index === -1 ? fallback : process.argv[index + 1] }
const baseline = argument("baseline", "0.8.3")
const rows = Number(argument("rows", "50000"))
const runs = Number(argument("runs", "3"))
const url = process.env.FRAMEWORK_TEST_PG_URL
if (!url) { console.error("compareReleases needs FRAMEWORK_TEST_PG_URL"); process.exit(2) }

const workspaceVersion = JSON.parse(readFileSync(join(repository, "packages/core/package.json"), "utf8")).version
const drizzleVersion = JSON.parse(readFileSync(join(repository, "node_modules/drizzle-orm/package.json"), "utf8")).version
const pgVersion = JSON.parse(readFileSync(join(repository, "node_modules/pg/package.json"), "utf8")).version

const installed = mkdtempSync(join(tmpdir(), "xonava-baseline-"))
writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "baseline", private: true, type: "module" }))
console.log(`Installing @xonava/core@${baseline} and @xonava/adapters@${baseline} into ${installed}`)
execFileSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", `@xonava/core@${baseline}`, `@xonava/adapters@${baseline}`, `drizzle-orm@${drizzleVersion}`, `pg@${pgVersion}`], { cwd: installed, stdio: "inherit" })

const worker = join(dirname(fileURLToPath(import.meta.url)), "compareReleases.worker.mjs")
function measure(label, root) {
  const results = []
  for (let run = 0; run < runs; run += 1) {
    const out = spawnSync(process.execPath, [worker, root, label, String(rows)], { env: { ...process.env, FRAMEWORK_TEST_PG_URL: url }, encoding: "utf8", maxBuffer: 1 << 26 })
    if (out.status !== 0) throw new Error(`${label} worker failed:\n${out.stderr}`)
    results.push(JSON.parse(out.stdout.trim().split("\n").at(-1)))
  }
  const names = [...new Set(results.flatMap((result) => Object.keys(result)))]
  return Object.fromEntries(names.map((name) => {
    const values = results.map((result) => result[name]).filter((value) => typeof value === "number").sort((a, b) => a - b)
    return [name, values.length === 0 ? results.map((result) => result[name]).find((value) => typeof value === "string") ?? "n/a" : values[Math.floor(values.length / 2)]]
  }))
}

const before = measure(`v${baseline.replaceAll(".", "_")}`, installed)
const after = measure("workspace", repository)
const table = Object.keys(after).map((name) => {
  const a = before[name]
  const b = after[name]
  const ratio = typeof a === "number" && typeof b === "number" ? `${(b / a).toFixed(2)}x` : "-"
  const show = (value) => (typeof value === "number" ? value.toFixed(3) : String(value))
  return { operation: name, [`${baseline} ms/op`]: show(a), ["workspace ms/op"]: show(b), "workspace / baseline": ratio }
})
console.log(`\nMedian of ${runs} runs, ${rows} seeded rows per table, ${process.platform} ${process.arch}, node ${process.version}\n`)
console.table(table)
const json = argument("json", undefined)
if (json) writeFileSync(json, JSON.stringify({ baseline, workspace: workspaceVersion, rows, runs, before, after }, null, 2))
