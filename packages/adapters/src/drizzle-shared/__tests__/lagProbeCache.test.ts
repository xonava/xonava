import { describe, expect, it, vi } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { assertRepositoryReadConsistency, type SourceLagPort, type SourceLagReading } from "@xonava/core/persistence"
import { cacheLagProbe } from "../lagProbeCache"

const lagAt = (lagMs: number, observedAtMs: number): SourceLagReading => ({ kind: "lag", lagMs, observedAtMs })
function probe(readings: (() => Promise<SourceLagReading> | SourceLagReading)[]) {
  let call = 0
  const readLag = vi.fn(async () => readings[Math.min(call++, readings.length - 1)]!())
  return { port: { readLag } as SourceLagPort, readLag }
}

describe("cacheLagProbe", () => {
  it("returns the port itself when the TTL is 0 or absent, so a read still probes every time", () => {
    const { port } = probe([() => lagAt(0, 0)])
    expect(cacheLagProbe(port, {})).toBe(port)
    expect(cacheLagProbe(port, { lagProbeTtlMs: 0 })).toBe(port)
  })

  it("refuses a TTL that is negative or not a number", () => {
    const { port } = probe([() => lagAt(0, 0)])
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => cacheLagProbe(port, { lagProbeTtlMs: bad })).toThrow(ConfigurationError)
  })

  it("reuses one reading inside the window, probes again at its end, and keeps the reading's own observation time", async () => {
    let now = 1_000
    const { port, readLag } = probe([() => lagAt(100, now), () => lagAt(200, now)])
    const cached = cacheLagProbe(port, { lagProbeTtlMs: 50 }, () => now)
    const first = await cached.readLag()
    now = 1_049
    expect(await cached.readLag()).toBe(first)
    expect(readLag).toHaveBeenCalledTimes(1)
    now = 1_050
    expect(await cached.readLag()).toEqual(lagAt(200, 1_050))
    expect(readLag).toHaveBeenCalledTimes(2)
  })

  it("shares one probe between reads that overlap, whatever each caller's io", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { port, readLag } = probe([async () => { await gate; return lagAt(5, 0) }])
    const cached = cacheLagProbe(port, { lagProbeTtlMs: 1_000 }, () => 0)
    const reads = [cached.readLag(), cached.readLag(), cached.readLag({ signal: new AbortController().signal })]
    release()
    expect((await Promise.all(reads)).map((reading) => reading.kind)).toEqual(["lag", "lag", "lag"])
    expect(readLag).toHaveBeenCalledTimes(1)
  })

  it("does not cache an unknown reading or a failure, and does not carry a failure to the next read", async () => {
    const { port, readLag } = probe([() => ({ kind: "unknown" }), () => { throw new Error("replica down") }, () => lagAt(1, 0)])
    const cached = cacheLagProbe(port, { lagProbeTtlMs: 1_000 }, () => 0)
    expect(await cached.readLag()).toEqual({ kind: "unknown" })
    await expect(cached.readLag()).rejects.toThrow("replica down")
    expect(await cached.readLag()).toEqual(lagAt(1, 0))
    expect(await cached.readLag()).toEqual(lagAt(1, 0))
    expect(readLag).toHaveBeenCalledTimes(3)
  })

  it("fails a read whose own io is already aborted without probing", async () => {
    const { port, readLag } = probe([() => lagAt(0, 0)])
    const cached = cacheLagProbe(port, { lagProbeTtlMs: 1_000 }, () => 0)
    const controller = new AbortController()
    controller.abort()
    await expect(cached.readLag({ signal: controller.signal })).rejects.toThrow()
    expect(readLag).not.toHaveBeenCalled()
  })

  it("never proves a lower lag than an uncached probe at the time of the read: a cached proof ages", async () => {
    let now = 10_000
    const clock = { now: () => new Date(now) }
    const replica = { source: "r", topology: "replica" as const, proves: ["eventual", "bounded-stale"] as const }
    const decide = async (port: SourceLagPort) => assertRepositoryReadConsistency({ class: "bounded-stale", maxLagMs: 1_000 } as never, { ...replica, lag: port } as never, { inTransaction: false, clock }).then((report) => report.lagMs, (error: Error) => error.name)
    const { port } = probe([() => lagAt(400, now)])
    const cached = cacheLagProbe(port, { lagProbeTtlMs: 5_000 }, () => now)
    expect(await decide(cached)).toBe(400)
    now += 300
    // The same reading, now 300 ms old: the proven lag grows with it, as it would have if the replica had not caught up.
    expect(await decide(cached)).toBe(700)
    now += 400
    expect(await decide(cached)).toBe("ReadConsistencyUnprovableError")
  })
})
