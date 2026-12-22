/**
 * Real child processes, signalled while busy (docs/spec/execution.md, "Shutdown"): no job is lost and none completes twice,
 * HTTP requests under way complete, keep-alive connections close and the process exits by itself. SIGKILL is the contrast.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { Agent, request } from "node:http"
import { connect } from "node:net"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import type { ShutdownReport } from "@xonava/core/execution"
import { timingScale } from "../vitest.config.js"
import { authorityFor } from "../integration/shared/executionAuthority.js"
import type { ReserveStartFixture } from "../integration/shared/reserveStartFixture.js"
import { bundleWorker } from "./jobReserveStartHarness.js"

export interface ShutdownSuiteTarget {
  readonly dialect: "pg" | "mysql"
  readonly database: string
  readonly fixture: () => ReserveStartFixture
  readonly createSchema: () => Promise<void>
  readonly dropSchema: () => Promise<void>
  readonly reset: () => Promise<void>
  readonly completions: () => Promise<readonly { jobId: string; workerId: string }[]>
}

const LEASE_MS = 60_000
const PATIENCE_MS = 20_000 * timingScale

class Worker {
  readonly lines: string[] = []
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  private errors = ""
  private waiting: (() => void)[] = []
  private constructor(readonly child: ChildProcessWithoutNullStreams) {
    let buffer = ""
    child.stdout.on("data", (chunk) => {
      buffer += String(chunk)
      const parts = buffer.split("\n")
      buffer = parts.pop()!
      this.lines.push(...parts)
      for (const wake of this.waiting.splice(0)) wake()
    })
    child.stderr.on("data", (chunk) => { this.errors += String(chunk) })
    this.exited = new Promise((resolve) => child.on("exit", (code, signal) => { resolve({ code, signal }); for (const wake of this.waiting.splice(0)) wake() }))
  }
  static async start(target: ShutdownSuiteTarget, workerId: string, mode: "hang" | "finish" | "ignore" | "handover", options: { leaseMs?: number; drainMs?: number } = {}): Promise<Worker> {
    const script = await bundleWorker("shutdownWorker")
    return new Worker(spawn(process.execPath, [script, target.dialect, target.database, workerId, mode, String(options.leaseMs ?? LEASE_MS), String(options.drainMs ?? 1_500)]))
  }
  matching(prefix: string): string[] { return this.lines.filter((line) => line.startsWith(prefix)) }
  async until(done: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + PATIENCE_MS
    while (!done()) {
      if (Date.now() > deadline || this.child.exitCode !== null) throw new Error(`worker never reached: ${what}\n${this.lines.join("\n")}\n${this.errors}`)
      await new Promise<void>((resolve) => { this.waiting.push(resolve); setTimeout(resolve, 100) })
    }
  }
  async port(): Promise<number> {
    await this.until(() => this.matching("LISTENING").length > 0, "listening")
    return Number(this.matching("LISTENING")[0]!.split(" ")[1])
  }
  async exit(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`worker did not exit\n${this.lines.join("\n")}\n${this.errors}`)), PATIENCE_MS) })
    try { return await Promise.race([this.exited, late]) } finally { clearTimeout(timer) }
  }
  report(): ShutdownReport { return JSON.parse(this.matching("REPORT ")[0]!.slice(7)) as ShutdownReport }
  kill(): void { if (this.child.exitCode === null) this.child.kill("SIGKILL") }
}

function get(port: number, path: string, agent: Agent | false = false): Promise<{ status: number; body: string; connection: string | undefined }> {
  return new Promise((resolve, reject) => {
    const call = request({ host: "127.0.0.1", port, path, agent }, (response) => {
      let body = ""
      response.on("data", (chunk) => { body += String(chunk) })
      response.on("end", () => resolve({ status: response.statusCode!, body, connection: response.headers.connection }))
      response.on("error", reject)
    })
    call.on("error", reject)
    call.end()
  })
}

export function defineGracefulShutdownSuite(target: ShutdownSuiteTarget): void {
  describe(`graceful shutdown of a real ${target.dialect} process`, () => {
    const workers: Worker[] = []
    const start = async (...args: Parameters<typeof Worker.start> extends [ShutdownSuiteTarget, ...infer Rest] ? Rest : never): Promise<Worker> => {
      const worker = await Worker.start(target, ...args)
      workers.push(worker)
      return worker
    }
    const enqueue = async (count: number, long: boolean, partitionKey?: string): Promise<string[]> => {
      const ids: string[] = []
      for (let index = 0; index < count; index++) {
        const executionScope = { kind: "system" as const, systemKey: "framework" }
        const job = await target.fixture().store.enqueue({ requester: { scope: "system" }, job: { executionScope, jobType: "shutdown.work", jobVersion: 1, ...(partitionKey === undefined ? {} : { partitionKey }), payload: { ms: 300, long }, maxAttempts: 2, runAt: new Date(Date.now() - (long ? 120_000 : 60_000) + index) }, authority: authorityFor(executionScope) })
        ids.push(job.id)
      }
      return ids
    }
    const rows = async (ids: readonly string[]) => Promise.all(ids.map((id) => target.fixture().row(id)))
    /** Every job succeeded, with exactly one completion each. */
    const expectAllDoneOnce = async (ids: readonly string[]) => {
      expect((await rows(ids)).map((row) => row.status)).toEqual(ids.map(() => "succeeded"))
      expect((await target.completions()).map((row) => row.jobId).sort()).toEqual([...ids].sort())
    }
    const finishWithAnotherWorker = async (ids: readonly string[], options: { leaseMs?: number } = {}) => {
      const next = await start("next", "finish", options)
      const deadline = Date.now() + PATIENCE_MS
      while ((await rows(ids)).some((row) => row.status !== "succeeded") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
      next.child.kill("SIGTERM")
      expect(await next.exit()).toEqual({ code: 0, signal: null })
    }

    beforeAll(async () => { await target.createSchema() }, 60_000)
    afterAll(async () => { await target.dropSchema() })
    beforeEach(async () => { await target.reset() })
    afterEach(() => { for (const worker of workers.splice(0)) worker.kill() })

    it("on SIGTERM drains requests and jobs, releases what misses the deadline and exits by itself", async () => {
      const long = await enqueue(1, true)
      const short = await enqueue(8, false)
      const worker = await start("first", "hang")
      const port = await worker.port()
      // An idle keep-alive connection, and one with a request under way when the signal arrives.
      const idleAgent = new Agent({ keepAlive: true, maxSockets: 1 })
      await get(port, "/", idleAgent)
      const idle = connect(port, "127.0.0.1")
      const idleClosed = new Promise<void>((resolve) => idle.on("close", () => resolve()))
      idle.write("GET / HTTP/1.1\r\nHost: test\r\n\r\n")
      idle.resume()
      const busyAgent = new Agent({ keepAlive: true, maxSockets: 1 })
      await worker.until(() => worker.matching("STARTED").length >= 3, "busy")
      const inFlight = get(port, "/slow", busyAgent)
      await worker.until(() => worker.matching("REQUEST").length === 1, "request under way")

      worker.child.kill("SIGTERM")
      // Still listening during the readiness delay, and saying it is not ready.
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(await get(port, "/ready")).toMatchObject({ status: 503, connection: "close" })
      await expect(inFlight).resolves.toEqual({ status: 200, body: "finished", connection: "close" })
      await idleClosed
      expect(await worker.exit()).toEqual({ code: 0, signal: null })
      await expect(get(port, "/")).rejects.toMatchObject({ code: "ECONNREFUSED" })
      idleAgent.destroy()
      busyAgent.destroy()

      const report = worker.report()
      expect(report).toMatchObject({ ok: true, clean: false, forced: false })
      expect(report.stages.map((stage) => `${stage.stage}:${stage.outcome}`)).toEqual(["readiness:completed", "drain:timed_out", "release:completed", "flush:skipped", "close:completed"])
      // The long job was released at once, with its attempt returned: nothing waits for a minute-long lease.
      expect(await target.fixture().row(long[0]!)).toMatchObject({ status: "retrying", attempts: 0, claimToken: null, leaseOwner: null, leaseExpiresAt: null })
      const after = await rows([...long, ...short])
      expect(after.every((row) => row.status === "succeeded" || (row.claimToken === null && row.attempts === 0))).toBe(true)
      const completed = await target.completions()
      expect(completed.length).toBe(after.filter((row) => row.status === "succeeded").length)

      await finishWithAnotherWorker([...long, ...short])
      await expectAllDoneOnce([...long, ...short])
    }, 90_000)

    it("survives more deployments than a job has attempts", async () => {
      const [id] = await enqueue(1, true)
      for (let deployment = 0; deployment < 4; deployment++) {
        const worker = await start(`deploy-${deployment}`, "hang", { drainMs: 200 })
        await worker.until(() => worker.matching("STARTED").length === 1, "running the job")
        worker.child.kill("SIGTERM")
        expect(await worker.exit()).toEqual({ code: 0, signal: null })
        expect(await target.fixture().row(id!)).toMatchObject({ status: "retrying", attempts: 0, claimToken: null })
      }
      await finishWithAnotherWorker([id!])
      await expectAllDoneOnce([id!])
    }, 90_000)

    it("never runs a job that ignores its signal in two processes, nor its partition's next job beside it", async () => {
      const leaseMs = 8_000
      const [stuck] = await enqueue(1, true, "account-1")
      const first = await start("stubborn", "ignore", { leaseMs, drainMs: 300 })
      await first.until(() => first.matching("STARTED").length === 1, "running the job")
      const [sibling] = await enqueue(1, false, "account-1")
      const [other] = await enqueue(1, false)
      const second = await start("second", "finish", { leaseMs })
      await second.until(() => second.matching("STARTED").length >= 1, "claiming what is free")

      first.child.kill("SIGTERM")
      expect(await first.exit()).toEqual({ code: 1, signal: null })
      // Up to the moment the old process was gone, the second one had started neither.
      const startedBeside = second.matching("STARTED").map((line) => line.split(" ")[1])
      expect(startedBeside).toEqual([other])
      expect(first.report()).toMatchObject({ ok: false, clean: false, unsettled: [{ kind: "job", id: stuck, type: "shutdown.work" }] })
      expect(await target.fixture().row(stuck!)).toMatchObject({ status: "running", attempts: 1, leaseOwner: "stubborn" })

      const ids = [stuck!, sibling!, other!]
      const deadline = Date.now() + PATIENCE_MS
      while ((await rows(ids)).some((row) => row.status !== "succeeded") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
      await expectAllDoneOnce(ids)
      // The lapse spent an attempt, as a crash does, and the partition kept its order.
      expect((await target.fixture().row(stuck!)).attempts).toBe(2)
      expect(second.matching("STARTED").map((line) => line.split(" ")[1])).toEqual([other, stuck, sibling])
    }, 90_000)

    it("hands such a job over at once when releaseUnsettled asks for it, at the price of the overlap", async () => {
      const [id] = await enqueue(1, true)
      const first = await start("overlapping", "handover", { drainMs: 300 })
      await first.until(() => first.matching("STARTED").length === 1, "running the job")
      const second = await start("second", "finish")
      await second.port()
      first.child.kill("SIGTERM")
      await second.until(() => second.matching("STARTED").length === 1, "taking the job over")
      expect(first.child.exitCode).toBeNull()
      expect(first.report()).toMatchObject({ ok: true, unsettled: [] })
      await first.exit()
      await expectAllDoneOnce([id!])
    }, 90_000)

    it("on a second signal stops waiting, releases and exits", async () => {
      const [id] = await enqueue(1, true)
      const worker = await start("impatient", "hang", { drainMs: 600_000 })
      await worker.until(() => worker.matching("STARTED").length === 1, "running the job")
      worker.child.kill("SIGTERM")
      await new Promise((resolve) => setTimeout(resolve, 800))
      expect(worker.child.exitCode).toBeNull()
      worker.child.kill("SIGTERM")
      expect(await worker.exit()).toEqual({ code: 1, signal: null })
      expect(worker.report()).toMatchObject({ forced: true, ok: false })
      expect(await target.fixture().row(id!)).toMatchObject({ status: "retrying", attempts: 0, claimToken: null })
    }, 60_000)

    it("after SIGKILL, by contrast, the job waits for its lease to expire and the attempt is spent", async () => {
      const [id] = await enqueue(1, true)
      const leaseMs = 4_000
      const worker = await start("killed", "hang", { leaseMs })
      await worker.until(() => worker.matching("STARTED").length === 1, "running the job")
      worker.child.kill("SIGKILL")
      expect(await worker.exit()).toEqual({ code: null, signal: "SIGKILL" })
      const held = await target.fixture().row(id!)
      expect(held).toMatchObject({ status: "running", attempts: 1, leaseOwner: "killed" })
      await expect(target.fixture().store.claimDue({ requester: { scope: "system" }, workerId: "early", leaseDurationMs: leaseMs, limit: 1 })).resolves.toEqual([])
      await finishWithAnotherWorker([id!], { leaseMs })
      await expectAllDoneOnce([id!])
      expect((await target.fixture().row(id!)).attempts).toBe(2)
    }, 90_000)
  })
}
