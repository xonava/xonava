import { describe, expect, it } from "vitest"
import type { CacheAdapter } from "@xonava/core/cache"
import { InMemoryCacheAdapter } from "@xonava/adapters/cache"
import { explore, unexpected, type Flow, type Outcome, type Rule } from "./explore"
import { FAULT_TEXT, type FaultMode, type Recorder } from "./recorder"

/**
 * The tool finds the bugs it is for. Each flow below is a small service with one planted bug; `sound` is the same service
 * without any. Its ports use the classes of the real table: `data` saves the row and the receipt, `extra` observes.
 */
interface Service {
  readonly store: { complete(key: string): Promise<void>; acquire(key: string): Promise<boolean> }
  readonly metrics: { record(name: string): void }
  readonly audit: { write(record: object): Promise<void> }
  readonly saved: Set<string>
}

const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) })
const nothing = () => undefined

function flow(name: string, act: (service: Service) => Promise<Outcome>, state?: (service: Service) => Awaited<ReturnType<Awaited<ReturnType<Flow["world"]>>["state"]>>): Flow {
  return {
    name,
    world: (recorder: Recorder) => {
      const saved = new Set<string>()
      const service: Service = {
        saved,
        store: recorder.wrap({ complete: (key: string) => { saved.add(key); return Promise.resolve() }, acquire: (key: string) => Promise.resolve(!saved.has(key)) }, { name: "store", ports: ["IdempotencyPort"] }),
        metrics: recorder.wrap({ record: nothing }, { name: "metrics", ports: ["MetricsPort"] }),
        audit: recorder.wrap({ write: () => Promise.resolve() }, { name: "audit", ports: ["AuditSink"], setting: "best-effort" }),
      }
      return Promise.resolve({ act: () => act(service), state: () => Promise.resolve(state?.(service) ?? [["work", [...saved].sort()]]) })
    },
  }
}

const quietly = (run: () => void): void => { try { run() } catch { /* an extra */ } }
const done: Outcome = { ok: true, answer: "done" }
const refused: Outcome = { ok: false, answer: "try again", wire: "try again" }

/** Saves one thing, and observes it without depending on it. */
const sound = async ({ store, metrics, audit }: Service): Promise<Outcome> => {
  try { if (await store.acquire("a")) await store.complete("a") } catch { return refused }
  quietly(() => { metrics.record("saved") })
  await Promise.race([audit.write({}).catch(nothing), wait(1_000)])
  return done
}

const planted: readonly (readonly [rule: Rule, where: string, mode: FaultMode, flow: Flow])[] = [
  ["extra changes the answer", "metrics.record#1", "fail", flow("throws with its metrics", async (service) => { await service.store.complete("a"); service.metrics.record("saved"); return done })],
  ["extra blocks the work", "audit.write#1", "hang", flow("waits for its audit", async ({ store, audit }) => { await store.complete("a"); await audit.write({}).catch(nothing); return done })],
  ["false success", "store.complete#1", "fail", flow("hides a failed save", async ({ store }) => { await store.complete("a").catch(nothing); return done })],
  ["half-saved", "store.complete#2", "fail", flow("saves in two steps", async ({ store }) => { try { await store.complete("a"); await store.complete("b") } catch { return refused } return done })],
  ["retry", "store.complete#1", "lost", flow("saves again on a retry", async ({ store, saved }) => { try { await store.complete(`row ${saved.size + 1}`) } catch { return refused } return done })],
  ["text reaches the client", "store.complete#1", "fail", flow("answers with the driver's text", async ({ store }) => { try { await store.complete("a") } catch (error) { return { ok: false, answer: "failed", wire: String(error) } } return done })],
  ["unhandled rejection", "audit.write#1", "fail", flow("forgets a promise", async ({ store, audit }) => { try { await store.complete("a") } catch { return refused } void audit.write({}); return done })],
]

describe("the failure-testing tool", () => {
  it("finds nothing in a sound service, and breaks each of its calls in each way", async () => {
    const report = await explore(flow("sound", sound))
    expect(report.violations).toEqual([])
    expect(report.calls.map((call) => `${call.id} ${call.class}`)).toEqual(["store.acquire#1 safety", "store.complete#1 data", "metrics.record#1 extra", "audit.write#1 extra"])
    // Two clean runs, three ways for each asynchronous call and one for the synchronous one.
    expect(report.runs).toBe(2 + 3 * 3 + 1)
  })

  it.each(planted)("reports %s at %s (%s)", async (rule, where, mode, broken) => {
    const report = await explore(broken)
    expect(report.violations).toContainEqual(expect.objectContaining({ flow: broken.name, call: where, mode, rule }))
    const line = unexpected(report, broken.name, []).find((text) => text.startsWith(`${broken.name} / ${where} / ${mode}: ${rule}`))
    expect(line).toBeDefined()
  })

  it("reports a wrong answer after a broken safety call, although the state is right", async () => {
    const guess = flow("guesses", async ({ store }) => ({ ok: true, answer: await store.acquire("a").catch(() => "perhaps") }))
    expect((await explore(guess)).violations).toContainEqual(expect.objectContaining({ call: "store.acquire#1", mode: "fail", rule: "false success" }))
  })

  it("reports a cache that fails the read when it cannot store the value: the bug that this tool was built after", async () => {
    // What CacheService.getOrSet did before 0.13.
    const getOrSet = (tolerant: boolean): Flow => ({
      name: "read through a cache",
      world: (recorder) => {
        const cache: CacheAdapter = recorder.wrap(new InMemoryCacheAdapter(), { name: "cache", ports: ["CacheAdapter"] })
        const act = async (): Promise<Outcome> => {
          const value = { rows: [1] }
          if (tolerant) await Promise.race([cache.set("key", value).catch(nothing), wait(1_000)])
          else await cache.set("key", value)
          return { ok: true, answer: value }
        }
        return Promise.resolve({ act, state: () => Promise.resolve([]) })
      },
    })
    const before = await explore(getOrSet(false))
    expect(before.violations.map(({ call, mode, rule }) => [call, mode, rule])).toEqual([
      ["cache.set#1", "fail", "extra changes the answer"], ["cache.set#1", "lost", "extra changes the answer"], ["cache.set#1", "hang", "extra blocks the work"],
    ])
    expect((await explore(getOrSet(true))).violations).toEqual([])
  })

  it("refuses a flow that calls no port, so it cannot pass by testing nothing", async () => {
    await expect(explore(flow("empty", () => Promise.resolve(done)))).rejects.toThrow("empty: no call was recorded")
  })

  it("refuses a flow whose clean run fails or never answers", async () => {
    await expect(explore(flow("fails", async ({ metrics }) => { metrics.record("x"); return Promise.resolve(refused) }))).rejects.toThrow("fails: the clean run does not succeed")
    await expect(explore(flow("stuck", ({ metrics }) => { metrics.record("x"); return new Promise(nothing) }))).rejects.toThrow("stuck: the clean run never answered")
  })

  it("refuses a flow that makes other calls each time", async () => {
    let runs = 0
    await expect(explore(flow("changes", async ({ metrics }) => { runs += 1; for (let call = 0; call < runs; call += 1) metrics.record("x"); return Promise.resolve(done) }))).rejects.toThrow("changes: the call list is not deterministic")
  })

  it("lets an allowed gap pass, and fails one that no longer happens or is allowed for another flow, mode or rule", async () => {
    const waits = planted[1]![3]
    const report = await explore(waits)
    const gap = { flow: waits.name, call: "audit.write", rule: "extra blocks the work", reason: "for this test" } as const
    expect(unexpected(report, waits.name, [gap])).toEqual([])
    expect(unexpected(report, waits.name, [{ ...gap, modes: ["hang"] }])).toEqual([])
    for (const other of [{ ...gap, modes: ["fail"] as const }, { ...gap, rule: "retry" as const }, { ...gap, call: "audit.write#2" }]) {
      expect(unexpected(report, waits.name, [other])).toEqual([expect.stringContaining("audit.write#1 / hang: extra blocks the work"), expect.stringContaining("no longer happens")])
    }
    expect(unexpected(report, waits.name, [{ ...gap, flow: "another" }])).toHaveLength(1)
    expect(unexpected(await explore(flow("sound", sound)), "sound", [{ ...gap, flow: "sound" }])).toEqual([expect.stringContaining("no longer happens")])
  })

  it("marks every injected error, so a leak is found", async () => {
    const seen: string[] = []
    await explore(flow("looks", async ({ store }) => { try { await store.complete("a") } catch (error) { seen.push(String(error)); return refused } return done }))
    expect(seen).toHaveLength(2)
    for (const text of seen) expect(text).toContain(FAULT_TEXT)
  })
})
