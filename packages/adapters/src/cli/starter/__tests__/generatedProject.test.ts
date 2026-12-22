// Proof that a generated project works as an installed application's does: it is linked to the built packages the way the examples
// are (the repository's node_modules holds the @xonava workspace links), then it is type-checked and its tests run. Nothing is installed.
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { runCli } from "../../index"
import { EXIT } from "../../exitCodes"
import { STARTER_DATABASES, type StarterDatabase } from "../names"

const repo = resolve(fileURLToPath(new URL("../../../../../../", import.meta.url)))
const nodeModules = join(repo, "node_modules")
const TIMEOUT = 300_000
const EXAMPLE: Readonly<Record<StarterDatabase, string>> = { pg: "hono-postgres", mysql: "hono-mysql", d1: "cloudflare-d1" }

/**
 * Links the project's node_modules the way an example's resolves: the repository's hoisted packages (including the @xonava workspace
 * links to the built packages) and the example's own, which npm keeps beside it. Nothing is installed.
 */
async function linkNodeModules(project: string, database: StarterDatabase): Promise<void> {
  const target = join(project, "node_modules")
  await mkdir(target)
  const link = async (source: string, destination: string) => {
    await rm(destination, { recursive: true, force: true })
    await symlink(source, destination, "dir")
  }
  for (const source of [nodeModules, join(repo, "examples", EXAMPLE[database], "node_modules")]) {
    for (const entry of await readdir(source).catch(() => [] as string[])) {
      if (entry === ".bin") continue
      if (entry.startsWith("@")) {
        await mkdir(join(target, entry), { recursive: true })
        for (const child of await readdir(join(source, entry))) await link(join(source, entry, child), join(target, entry, child))
      } else await link(join(source, entry), join(target, entry))
    }
  }
}

const cliIo = (cwd: string) => {
  const out: string[] = []
  const err: string[] = []
  return {
    io: { stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text), loadConfig: async () => { throw new Error("no config") }, signal: new AbortController().signal, env: {}, cwd },
    text: () => out.join("") + err.join(""),
  }
}

function run(file: string, args: string[], cwd: string): Promise<{ code: number; output: string }> {
  return new Promise((done) => {
    execFile(process.execPath, [file, ...args], { cwd, timeout: TIMEOUT, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      done({ code: error === null ? 0 : typeof error.code === "number" ? error.code : 1, output: `${stdout}${stderr}` })
    })
  })
}

let scratch: string
beforeAll(async () => { scratch = await mkdtemp(join(tmpdir(), "xonava-proof-")) })
afterAll(async () => { await rm(scratch, { recursive: true, force: true }) })

describe("a generated project", () => {
  for (const database of STARTER_DATABASES as readonly StarterDatabase[]) {
    it(`${database}: type-checks, and its generated entity denies access by default`, async () => {
      const project = join(scratch, `shop-${database}`)
      const init = cliIo(scratch)
      expect(await runCli(["init", project, "--database", database], init.io), init.text()).toBe(EXIT.ok)
      await linkNodeModules(project, database)

      const generate = cliIo(scratch)
      const code = await runCli(["generate", "entity", "invoices", "--field", "title:string", "--field", "paid:boolean", "--field", "amountCents:integer", "--dir", project], generate.io)
      expect(code, generate.text()).toBe(EXIT.ok)

      const check = await run(join(nodeModules, "typescript", "bin", "tsc"), ["-p", "tsconfig.json", "--noEmit"], project)
      expect(check.code, check.output).toBe(0)

      const test = await run(join(nodeModules, "vitest", "vitest.mjs"), ["run", "test/invoices.test.ts"], project)
      expect(test.code, test.output).toBe(0)
      expect(test.output).toMatch(/1 passed/)
    }, TIMEOUT)
  }
})
