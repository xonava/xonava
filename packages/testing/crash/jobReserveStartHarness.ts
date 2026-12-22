import { spawn } from "node:child_process"
import { rmSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const here = dirname(fileURLToPath(import.meta.url))
let bundled: Promise<string> | undefined

/**
 * Bundles the TypeScript worker (and the real job store it uses) into one ES module. It lives under node_modules/.cache so
 * that Node resolves the database drivers (kept external) the same way it does for the tests; it is never committed.
 */
export function bundleJobReserveWorker(): Promise<string> {
  return bundled ??= bundleWorker("jobReserveWorker")
}

/** `bundleJobReserveWorker` for any worker in this directory. */
export function bundleWorker(name: string): Promise<string> {
  return (async () => {
    const outDir = join(here, "..", "node_modules", ".cache", "xonava-crash")
    await mkdir(outDir, { recursive: true })
    const outfile = join(outDir, `${name}-${process.pid}.mjs`)
    await build({
      entryPoints: [join(here, `${name}.ts`)], outfile, bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "silent",
      tsconfig: join(here, "..", "tsconfig.json"),
      external: ["pg", "mysql2", "mysql2/*", "drizzle-orm", "drizzle-orm/*", "miniflare"],
    })
    process.once("exit", () => rmSync(outfile, { force: true }))
    return outfile
  })()
}

export interface CrashedWorker { token: string }

/**
 * Runs the worker until it holds its claim, then kills the process with SIGKILL: no release, no completion, no cleanup.
 * `phase` "reserve" stops right after the claim, "start" after the claim was started as well.
 */
export async function crashWorkerAfter(args: { dialect: "pg" | "mysql" | "d1"; phase: "reserve" | "start"; workerId: string; leaseMs: number; persistPath?: string }): Promise<CrashedWorker> {
  const script = await bundleJobReserveWorker()
  const child = spawn(process.execPath, [script, args.dialect, args.phase, args.workerId, String(args.leaseMs), args.persistPath ?? ""], { stdio: ["ignore", "pipe", "pipe"] })
  return new Promise<CrashedWorker>((resolve, reject) => {
    let output = ""
    let errors = ""
    let token = ""
    let settled = false
    const timer = setTimeout(() => { child.kill("SIGKILL"); fail(new Error(`worker did not reach its claim within 60 s\n${errors}`)) }, 60_000)
    const fail = (error: Error): void => { if (!settled) { settled = true; clearTimeout(timer); reject(error) } }
    child.stderr.on("data", (chunk) => { errors += String(chunk) })
    child.stdout.on("data", (chunk) => {
      output += String(chunk)
      const claimed = /RESERVED:(\S+)/.exec(output)
      if (claimed) token = claimed[1]!
      if (output.includes("HOLDING") && !settled) child.kill("SIGKILL")
    })
    child.on("error", fail)
    child.on("exit", (code, signal) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      if (signal === "SIGKILL" && token) resolve({ token })
      else reject(new Error(`worker exited ${String(code ?? signal)} before holding its claim\n${errors}`))
    })
  })
}
