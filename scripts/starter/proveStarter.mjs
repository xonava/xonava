// Proves a project made by `xonava init` works as an installed application's does, for one database:
//   init into a temporary directory, link its node_modules the way an example's resolves (the repository's hoisted packages,
//   including the @xonava workspace links to the built packages, and the example's own), generate an entity, then run the project's
//   own typecheck, build, migrate and test scripts. The application reads its database from .env, the tests from .env.test.
//   Nothing is installed or fetched. The database's test needs its URL in the environment:
//   pg needs DATABASE_URL (a PostgreSQL server), mysql needs DATABASE_URL (a MySQL 8 server), d1 needs nothing.
// Usage: node scripts/starter/proveStarter.mjs <pg|mysql|d1>
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { repoRoot } from "./starterTemplates.mjs"

const EXAMPLE = { pg: "hono-postgres", mysql: "hono-mysql", d1: "cloudflare-d1" }
const database = process.argv[2]
if (!(database in EXAMPLE)) {
  console.error(`usage: node scripts/starter/proveStarter.mjs <${Object.keys(EXAMPLE).join("|")}>`)
  process.exit(2)
}
if (database !== "d1" && !process.env.DATABASE_URL) {
  console.error(`the ${database} project's tests need DATABASE_URL, a ${database === "pg" ? "PostgreSQL" : "MySQL 8"} server they may reset. Fix: set it, then run again.`)
  process.exit(2)
}

const { runCli } = await import("@xonava/adapters/cli")
const nodeModules = join(repoRoot, "node_modules")

async function link(source, destination) {
  await rm(destination, { recursive: true, force: true })
  await symlink(source, destination, "dir")
}

async function linkNodeModules(project) {
  const target = join(project, "node_modules")
  await mkdir(target)
  for (const source of [nodeModules, join(repoRoot, "examples", EXAMPLE[database], "node_modules")]) {
    for (const entry of await readdir(source).catch(() => [])) {
      if (entry === ".bin") continue
      if (entry.startsWith("@")) {
        await mkdir(join(target, entry), { recursive: true })
        for (const child of await readdir(join(source, entry))) await link(join(source, entry, child), join(target, entry, child))
      } else await link(join(source, entry), join(target, entry))
    }
  }
}

/**
 * Runs a script from the project's package.json the way npm does: through sh, with the repository's binaries first on PATH.
 * DATABASE_URL is removed from its environment, so the script can only see a database through the project's own files.
 */
function runScript(project, name, command) {
  const env = { ...process.env, PATH: `${join(nodeModules, ".bin")}:${process.env.PATH}` }
  delete env.DATABASE_URL
  return new Promise((done) => {
    const child = spawn("sh", ["-c", command], { cwd: project, stdio: "inherit", env })
    child.on("exit", (code) => {
      if (code !== 0) console.error(`script "${name}" failed with exit code ${code}`)
      done(code ?? 1)
    })
  })
}

const logs = []
const io = { stdout: (text) => logs.push(text), stderr: (text) => logs.push(text), loadConfig: async () => { throw new Error("no config") }, signal: new AbortController().signal, env: {}, cwd: process.cwd() }
const scratch = await mkdtemp(join(tmpdir(), `xonava-starter-${database}-`))
let failed = false
try {
  const project = join(scratch, `shop-${database}`)
  const init = await runCli(["init", project, "--database", database], io)
  if (init !== 0) throw new Error(`init failed:\n${logs.join("")}`)
  await linkNodeModules(project)
  logs.length = 0
  const generated = await runCli(["generate", "entity", "invoices", "--field", "title:string", "--field", "paid:boolean", "--field", "amountCents:integer", "--dir", project], io)
  if (generated !== 0) throw new Error(`generate entity failed:\n${logs.join("")}`)
  const manifest = JSON.parse(await readFile(join(project, "package.json"), "utf8"))
  const url = process.env.DATABASE_URL ?? ""
  // The application reads .env, the tests read .env.test. Each step gets only the file it must read: migrate gets the real database
  // in .env; the tests get a real database in .env.test and an unreachable one in .env, so a test that read .env would fail.
  const unreachable = url.replace(/\/\/[^/]*\//, "//nobody:nothing@127.0.0.1:1/")
  const steps = [["typecheck", undefined], ["build", undefined]]
  if (database !== "d1") steps.push(["migrate", () => writeFile(join(project, ".env"), `DATABASE_URL=${url}\n`)])
  steps.push(["test", () => (database === "d1" ? undefined : Promise.all([
    writeFile(join(project, ".env.test"), `DATABASE_URL=${url}\n`),
    writeFile(join(project, ".env"), `DATABASE_URL=${unreachable}\n`),
  ]))])
  for (const [name, prepare] of steps) {
    if (manifest.scripts[name] === undefined) continue
    if (prepare !== undefined) await prepare()
    console.log(`== ${database}: npm run ${name} (${manifest.scripts[name]})`)
    if ((await runScript(project, name, manifest.scripts[name])) !== 0) { failed = true; break }
  }
} finally {
  await rm(scratch, { recursive: true, force: true })
}
if (failed) process.exit(1)
console.log(`starter proof passed for ${database}: init, generate entity, typecheck, build and test`)
