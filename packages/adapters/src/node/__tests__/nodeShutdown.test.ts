import { Agent, createServer, request, type Server } from "node:http"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createShutdownCoordinator, type ShutdownReport } from "@xonava/core/execution"
import { installShutdownSignals, registerHttpServer, type ShutdownProcess } from "../index"

const servers: Server[] = []
const agents: Agent[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const server of servers.splice(0)) server.closeAllConnections()
  for (const agent of agents.splice(0)) agent.destroy()
})

interface Held { finish: () => void; response: import("node:http").ServerResponse }

async function listen(shutdown: ReturnType<typeof createShutdownCoordinator>, early = false) {
  const held: Held[] = []
  const server = createServer((req, res) => {
    if (req.url === "/fast") return void res.end("ok")
    if (early) res.write("part,")
    held.push({ finish: () => res.end("done"), response: res })
  })
  server.keepAliveTimeout = 60_000
  servers.push(server)
  registerHttpServer(shutdown, server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as { port: number }).port
  const get = (path: string) => new Promise<{ body: string; connection: string | undefined }>((resolve, reject) => {
    const agent = new Agent({ keepAlive: true })
    agents.push(agent)
    request({ host: "127.0.0.1", port, path, agent }, (response) => {
      let body = ""
      response.on("data", (chunk) => { body += String(chunk) })
      response.on("end", () => resolve({ body, connection: response.headers.connection }))
      response.on("error", reject)
    }).on("error", reject).end()
  })
  const until = async (count: number) => { while (held.length < count) await new Promise((resolve) => setTimeout(resolve, 5)) }
  return { server, held, get, until }
}

describe("registerHttpServer", () => {
  it("completes requests under way, asks their clients to close and drops idle connections", async () => {
    const shutdown = createShutdownCoordinator()
    const world = await listen(shutdown)
    await expect(world.get("/fast")).resolves.toEqual({ body: "ok", connection: "keep-alive" })
    const inFlight = world.get("/held")
    await world.until(1)
    const running = shutdown.run()
    await new Promise((resolve) => setImmediate(resolve))
    world.held[0]!.finish()
    await expect(inFlight).resolves.toEqual({ body: "done", connection: "close" })
    await expect(running).resolves.toMatchObject({ clean: true })
    expect(world.server.listening).toBe(false)
  })

  it("names its participant, and leaves idle connections alone until shutdown", async () => {
    const shutdown = createShutdownCoordinator()
    const register = vi.spyOn(shutdown, "register")
    const world = await listen(shutdown)
    const idle = vi.spyOn(world.server, "closeIdleConnections")
    await world.get("/fast")
    await new Promise((resolve) => setImmediate(resolve))
    expect(register).toHaveBeenCalledWith("http", expect.anything())
    expect(idle).not.toHaveBeenCalled()
    await shutdown.run()
    expect(idle).toHaveBeenCalled()
  })

  it("asks to close during the readiness delay, while still listening", async () => {
    const shutdown = createShutdownCoordinator({ readinessDelayMs: 100 })
    const world = await listen(shutdown)
    const running = shutdown.run()
    await expect(world.get("/fast")).resolves.toEqual({ body: "ok", connection: "close" })
    await expect(running).resolves.toMatchObject({ clean: true })
  })

  it("closes a connection whose headers had already left once its response ends", async () => {
    const shutdown = createShutdownCoordinator()
    const world = await listen(shutdown, true)
    const inFlight = world.get("/held")
    await world.until(1)
    const running = shutdown.run()
    await new Promise((resolve) => setImmediate(resolve))
    world.held[0]!.finish()
    await expect(inFlight).resolves.toEqual({ body: "part,done", connection: "keep-alive" })
    // Without closing idle connections the server would wait out the 60 second keep-alive.
    await expect(running).resolves.toMatchObject({ clean: true })
  })

  it("destroys what is still open at the drain deadline", async () => {
    const shutdown = createShutdownCoordinator({ drainTimeoutMs: 30 })
    const world = await listen(shutdown)
    const inFlight = world.get("/held")
    const failed = expect(inFlight).rejects.toThrow()
    await world.until(1)
    const report = await shutdown.run()
    await failed
    expect(report).toMatchObject({ ok: true, clean: false })
    expect(report.stages[2]).toMatchObject({ stage: "release", outcome: "completed" })
  })

  it("treats a server that is not listening as stopped, and reports another close failure", async () => {
    const idle = createShutdownCoordinator()
    registerHttpServer(idle, createServer())
    await expect(idle.run()).resolves.toMatchObject({ clean: true })

    const broken = createShutdownCoordinator()
    const server = createServer()
    server.close = ((done: (error?: Error) => void) => { done(new Error("cannot close")); return server }) as never
    registerHttpServer(broken, server, "api")
    expect((await broken.run()).stages[1]!.failures).toEqual([{ name: "api", error: "Error: cannot close" }])
  })
})

function fakeProcess() {
  const listeners = new Map<string, () => void>()
  const target = {
    exitCode: undefined as number | undefined,
    on: vi.fn((signal: string, listener: () => void) => { listeners.set(signal, listener) }),
    off: vi.fn((signal: string) => { listeners.delete(signal) }),
    exit: vi.fn(),
  }
  return { target: target as typeof target & ShutdownProcess, listeners, send: (signal = "SIGTERM") => listeners.get(signal)!() }
}

describe("installShutdownSignals", () => {
  it("installs nothing until asked, then listens for SIGTERM and SIGINT and can be removed", () => {
    const before = process.listenerCount("SIGTERM")
    const world = fakeProcess()
    expect(world.listeners.size).toBe(0)
    const remove = installShutdownSignals(createShutdownCoordinator(), { process: world.target })
    expect([...world.listeners.keys()]).toEqual(["SIGTERM", "SIGINT"])
    remove()
    expect(world.listeners.size).toBe(0)
    const removeReal = installShutdownSignals(createShutdownCoordinator())
    expect(process.listenerCount("SIGTERM")).toBe(before + 1)
    removeReal()
    expect(process.listenerCount("SIGTERM")).toBe(before)
  })

  it("sets the exit code from the report and ends the process only if it does not end itself", async () => {
    vi.useFakeTimers()
    const world = fakeProcess()
    const reports: ShutdownReport[] = []
    installShutdownSignals(createShutdownCoordinator(), { process: world.target, signals: ["SIGHUP"], onReport: (report) => { reports.push(report); throw new Error("observer") } })
    world.send("SIGHUP")
    await vi.advanceTimersByTimeAsync(0)
    expect(reports).toHaveLength(1)
    expect(world.target.exitCode).toBe(0)
    await vi.advanceTimersByTimeAsync(9_999)
    expect(world.target.exit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(world.target.exit).toHaveBeenCalledExactlyOnceWith(0)
  })

  it("exits 1 after a shutdown that was not ok, and keeps a code already set", async () => {
    const failing = createShutdownCoordinator()
    failing.register("broken", { stop: () => { throw new Error("no") } })
    const world = fakeProcess()
    installShutdownSignals(failing, { process: world.target, exitAfterMs: 0 })
    world.send()
    await failing.run()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(world.target.exit).toHaveBeenCalledExactlyOnceWith(1)

    const kept = fakeProcess()
    kept.target.exitCode = 3
    installShutdownSignals(createShutdownCoordinator(), { process: kept.target, exitAfterMs: 0 })
    kept.send()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(kept.target.exit).toHaveBeenCalledExactlyOnceWith(3)
  })

  it("forces on the second signal, ends what will not let go, and exits at once on the third", async () => {
    vi.useFakeTimers()
    const shutdown = createShutdownCoordinator({ drainTimeoutMs: 600_000, releaseTimeoutMs: 600_000 })
    shutdown.register("stuck", { stop: () => new Promise(() => undefined) })
    const world = fakeProcess()
    installShutdownSignals(shutdown, { process: world.target, forceExitMs: 50 })
    world.send()
    await vi.advanceTimersByTimeAsync(10)
    expect(shutdown.releaseSignal.aborted).toBe(false)
    world.send("SIGINT")
    await vi.advanceTimersByTimeAsync(0)
    expect(shutdown.releaseSignal.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(49)
    expect(world.target.exit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(world.target.exit).toHaveBeenCalledExactlyOnceWith(1)
    world.send()
    expect(world.target.exit).toHaveBeenCalledTimes(2)
  })

  it("refuses times a timer cannot hold", () => {
    for (const options of [{ forceExitMs: -1 }, { exitAfterMs: 1.5 }, { exitAfterMs: 2_147_483_648 }]) {
      expect(() => installShutdownSignals(createShutdownCoordinator(), { ...options, process: fakeProcess().target })).toThrow(/milliseconds/)
    }
  })
})
