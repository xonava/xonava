import { describe, expect, it } from "vitest"
import { DOC_FIELDS, projectingMemory, pushdownApp, scenarios, seedDocs, seedPeople, type Row, type Scenario } from "./abacProjectionFixture"
import { docReader, SharedCache } from "./customReadFixture"

const tables = () => ({ pd_doc: structuredClone(seedDocs) as unknown as Row[], pd_person: structuredClone(seedPeople) as unknown as Row[] })

describe("a custom read shows what the entity's own list shows", () => {
  for (const tenant of ["t1", "t2"]) for (const scenario of [undefined, ...scenarios]) {
    it(`${tenant}: ${scenario?.name ?? "no scenario"}`, async () => {
      const { persistence } = projectingMemory(tables())
      const { docHandlers, get } = pushdownApp({ provider: () => persistence, scenario, abacProjection: "full", tenant })
      const list = await docHandlers.list(get("/docs?pageSize=50"))
      const expected = (await list.json() as { rows: Row[] }).rows
      const answer = await docReader({ provider: () => persistence, scenario: () => scenario, tenant })()
      expect(answer.status).toBe(200)
      expect(answer.body.rows).toEqual(expected)
      expect(expected.length).toBeGreaterThan(0)
    })
  }
})

/** A small repeatable generator: the same seed makes the same requests, so a failure can be replayed. */
function generator(seed: number) {
  let state = seed
  return (below: number) => { state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff; return (state >>> 8) % below }
}

describe("cached answers never cross tenants, permissions or callers", () => {
  const settings: readonly boolean[] = [false, true]
  for (const shareAcrossCallers of settings) for (let seed = 1; seed <= 12; seed += 1) {
    it(`${shareAcrossCallers ? "shared by callers" : "one caller each"}, case ${seed}`, async () => {
      const next = generator(seed * 7919 + (shareAcrossCallers ? 1 : 0))
      const { persistence, calls } = projectingMemory(tables())
      const cache = new SharedCache()
      // The policies of two permission sets; a step may change either while the handlers and the cache live on.
      const sets: (Scenario | undefined)[] = [scenarios[next(scenarios.length)], scenarios[next(scenarios.length)]]
      const people = ["t1", "t2"].flatMap((tenant) => [0, 1].flatMap((set) => ["ann", "bob"].map((actor) => {
        const shared = { provider: () => persistence, scenario: () => sets[set], tenant, actor: `${actor}-${set}` }
        return { tenant, cached: docReader({ ...shared, cache, shareAcrossCallers }), live: docReader(shared) }
      })))
      let served = 0
      for (let step = 0; step < 60; step += 1) {
        if (next(8) === 0) sets[next(2)] = scenarios[next(scenarios.length)]
        const person = people[next(people.length)]!
        const status = [undefined, "open", "closed"][next(3)]
        const before = calls.length
        const cached = await person.cached(status)
        if (calls.length === before) served += 1
        const live = await person.live(status)
        expect(live.status).toBe(200)
        expect(cached).toEqual(live)
        for (const row of cached.body.rows ?? []) {
          const stored = seedDocs.find((doc) => doc.id === row.id) as unknown as Row | undefined
          if (stored && "tenantId" in row && row.tenantId !== "[REDACTED]") expect(stored.tenantId).toBe(person.tenant)
        }
      }
      // The comparison means something only when the cache did answer.
      expect(served).toBeGreaterThan(5)
    })
  }

  it("stops showing a field at once when a policy starts to mask it, and never stores its value for the masked reader", async () => {
    const { persistence } = projectingMemory(tables())
    let scenario: Scenario | undefined = scenarios[0]
    const read = docReader({ provider: () => persistence, scenario: () => scenario, tenant: "t1", cache: new SharedCache() })
    expect((await read()).body.rows![0]!.secret).toBe("s-1")
    expect((await read()).body.rows![0]!.secret).toBe("s-1")
    scenario = scenarios.find((candidate) => candidate.name === "mask always")
    const masked = await read()
    expect(JSON.stringify(masked.body)).not.toContain("s-1")
    expect(Object.keys(masked.body.rows![0]!).sort()).toEqual([...DOC_FIELDS].sort())
  })
})
