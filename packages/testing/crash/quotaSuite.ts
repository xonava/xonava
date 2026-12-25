import { spawn } from "node:child_process"
import { expect, it } from "vitest"
import type { QuotaPort, QuotaRequest } from "@xonava/core/quota"
import { bundleWorker } from "./jobReserveStartHarness.js"

export interface QuotaCrashDriver {
  readonly dialect: "pg" | "mysql" | "d1"
  /** What the worker connects to: a URL, or the directory of the D1 database. */
  target(): string
  /** Runs `work` over a store of this process. On D1 the files belong to one process at a time, so the store opens after the worker is gone. */
  withStore<T>(work: (store: Required<QuotaPort>) => Promise<T>): Promise<T>
}

async function killWorker(driver: QuotaCrashDriver, phase: "inside" | "after", request: QuotaRequest): Promise<void> {
  const script = await bundleWorker("quotaWorker")
  const child = spawn(process.execPath, [script, driver.dialect, phase, driver.target(), JSON.stringify(request)], { stdio: ["ignore", "pipe", "pipe"] })
  await new Promise<void>((resolve, reject) => {
    let errors = ""
    let stopped = false
    child.stderr.on("data", (chunk) => { errors += String(chunk) })
    child.stdout.on("data", (chunk) => { if (String(chunk).includes("STOPPED")) { stopped = true; child.kill("SIGKILL") } })
    child.on("error", reject)
    child.on("exit", (code) => { if (stopped) resolve(); else reject(new Error(errors || `worker exited ${code}`)) })
  })
}

export function defineQuotaCrashTests(driver: QuotaCrashDriver): void {
  const request = (key: string): QuotaRequest => ({ quotaKey: "crash", subject: { scope: { kind: "tenant", tenantId: `${key}-${Date.now().toString(36)}` } }, amount: 2, limit: 3, windowMs: 1e15, idempotencyKey: key })

  it("a process killed before its commit has counted nothing, and holds no lock", async () => {
    const value = request("inside")
    await killWorker(driver, "inside", value)
    await driver.withStore(async (store) => {
      expect(await store.inspect(value)).toMatchObject({ used: 0 })
      expect(await store.consume(value)).toMatchObject({ allowed: true, used: 2 })
      expect(await store.consume({ ...value, idempotencyKey: "other" })).toMatchObject({ allowed: false, used: 2 })
    })
  })

  it("a process killed after its commit counted once, and the retry with the same key gets the first answer", async () => {
    const value = request("after")
    await killWorker(driver, "after", value)
    await driver.withStore(async (store) => {
      expect(await store.inspect(value)).toMatchObject({ used: 2 })
      expect(await store.consume(value)).toMatchObject({ allowed: true, used: 2, remaining: 1 })
      expect(await store.inspect(value)).toMatchObject({ used: 2 })
    })
  })
}
