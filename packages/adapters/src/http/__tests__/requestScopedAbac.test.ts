import { describe, expect, it, vi } from "vitest"
import { InMemoryCacheAdapter } from "../../cache/inMemoryCacheAdapter"
import { CRUD } from "../crud"
import { forgetRequestAbacBundles, withRequestScopedAbacBundle } from "../requestScopedAbac"
import type { FrameworkAdapterDeps } from "../../server"
import { allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "./canonicalRequest"
import { DOC_MODULE, TENANT, bundleFor, listPaths, projectingMemory, pushdownEntities, scenarios, seedDocs, seedPeople, type Row, type Scenario } from "./abacProjectionFixture"

/**
 * One request resolves one ABAC bundle per module. The parity half proves that answers (bodies and refusals) are the
 * answers a resolution per use gave: every request is also run on a freshly built app, which can share nothing.
 */

const tables = (): Record<string, Row[]> => ({ pd_doc: seedDocs.map((row) => ({ ...row })), pd_person: seedPeople.map((row) => ({ ...row })) })

function app(state: { scenario: Scenario | undefined; fail?: boolean; missing?: boolean }) {
  const calls: string[] = []
  const store = projectingMemory(tables())
  const { doc, person } = pushdownEntities({})
  const cache = new InMemoryCacheAdapter()
  ;(cache as { capabilities: unknown }).capabilities = { tagGenerationConsistency: "linearizable", coherenceScope: "shared" }
  const handlers = CRUD(doc, {
    adapterDeps: {
      assertValidCsrf: () => undefined,
      resolveModuleAuthorizationFacts: ({ moduleKey }: { moduleKey: string }) => allowAllModuleFacts({ moduleKey }),
      resolveAbacBundle: async ({ moduleKey }: { moduleKey: string }) => {
        calls.push(moduleKey)
        if (state.fail) throw new Error("policy store down")
        return state.missing ? null : bundleFor(state.scenario, moduleKey)
      },
    } as never,
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: TENANT }), DOC_MODULE),
    scope: { scope: "tenant" as const },
    createPersistence: () => store.persistence,
    getCacheAdapter: () => Promise.resolve(cache),
    resources: [person, doc],
    runtimeCapabilities: { deferredExecution: false, cache: true },
  } as never)
  return { calls, list: (path: string) => handlers.list(new Request(`https://pd.test${path}`)) }
}
const answer = async (response: Response) => ({ status: response.status, body: await response.text() })

describe("one ABAC bundle per module per request", () => {
  it("resolves the doc bundle once for a list, however many times the handlers ask", async () => {
    const built = app({ scenario: scenarios[0] })
    expect((await built.list("/docs?pageSize=5")).status).toBe(200)
    expect(built.calls).toEqual([DOC_MODULE])
  })

  it("resolves each module once when the list includes a related entity", async () => {
    const built = app({ scenario: scenarios[0] })
    expect((await built.list("/docs?pageSize=5&include=author")).status).toBe(200)
    expect([...built.calls].sort()).toEqual([...new Set(built.calls)].sort())
    expect(built.calls.length).toBeLessThanOrEqual(2)
  })

  it("resolves again for the next request: nothing is shared across requests", async () => {
    const built = app({ scenario: scenarios[0] })
    await built.list("/docs?pageSize=5")
    await built.list("/docs?pageSize=5")
    expect(built.calls).toEqual([DOC_MODULE, DOC_MODULE])
  })
})

describe("answers equal those of an app that shares nothing", () => {
  for (const scenario of scenarios) {
    it(`${scenario.name}: bodies, field sets, sorts and refusals`, async () => {
      const shared = app({ scenario })
      for (const path of [...listPaths(), "/docs?pageSize=5&include=author", "/docs?pageSize=5&include=author&fields=id,authorId,title"]) {
        const expected = await answer(await app({ scenario }).list(path))
        expect(await answer(await shared.list(path)), path).toEqual(expected)
      }
      expect(new Set(shared.calls.slice(0, 1))).toEqual(new Set([DOC_MODULE]))
    })
  }

  it("follows a policy change from one request to the next", async () => {
    const state: { scenario: Scenario | undefined } = { scenario: scenarios[0] }
    const shared = app(state)
    const answers: unknown[] = []
    for (const scenario of [scenarios[0], scenarios[1], scenarios[0], undefined, scenarios[2]]) {
      state.scenario = scenario
      const expected = await answer(await app({ scenario }).list("/docs?pageSize=5"))
      const actual = await answer(await shared.list("/docs?pageSize=5"))
      expect(actual).toEqual(expected)
      answers.push(actual.body)
    }
    expect(new Set(answers).size).toBeGreaterThan(1)
  })

  it("refuses with the same response when the bundle is unavailable, and when the policy store fails, then recovers", async () => {
    const state: { scenario: Scenario | undefined; fail?: boolean; missing?: boolean } = { scenario: scenarios[0], missing: true }
    const shared = app(state)
    const refused = await answer(await app({ scenario: scenarios[0], missing: true }).list("/docs?pageSize=5"))
    expect(refused.status).toBe(403)
    expect(await answer(await shared.list("/docs?pageSize=5"))).toEqual(refused)
    state.missing = false
    state.fail = true
    const failed = await answer(await app({ scenario: scenarios[0], fail: true }).list("/docs?pageSize=5"))
    expect(failed.status).toBeGreaterThanOrEqual(500)
    expect(await answer(await shared.list("/docs?pageSize=5"))).toEqual(failed)
    state.fail = false
    expect((await shared.list("/docs?pageSize=5")).status).toBe(200)
  })
})

describe("withRequestScopedAbacBundle", () => {
  const context = () => ({ identity: { actor: { kind: "user" } } }) as never
  const deps = (resolve: FrameworkAdapterDeps["resolveAbacBundle"]) => ({ assertValidCsrf: () => undefined, resolveAbacBundle: resolve }) as unknown as FrameworkAdapterDeps

  it("returns the first answer for the same context and module, and asks again for another module or context", async () => {
    const resolve = vi.fn(async ({ moduleKey }: { moduleKey: string }) => ({ moduleKey }) as never)
    const wrapped = withRequestScopedAbacBundle(deps(resolve))
    const one = context()
    const a = await wrapped.resolveAbacBundle({ moduleKey: "m1", context: one })
    expect(await wrapped.resolveAbacBundle({ moduleKey: "m1", context: one })).toBe(a)
    expect(await wrapped.resolveAbacBundle({ moduleKey: "m2", context: one })).not.toBe(a)
    expect(await wrapped.resolveAbacBundle({ moduleKey: "m1", context: context() })).not.toBe(a)
    expect(resolve).toHaveBeenCalledTimes(3)
  })

  it("shares one pending resolution between concurrent askers", async () => {
    const resolve = vi.fn(async () => ({}) as never)
    const wrapped = withRequestScopedAbacBundle(deps(resolve))
    const one = context()
    const [a, b] = await Promise.all([wrapped.resolveAbacBundle({ moduleKey: "m", context: one }), wrapped.resolveAbacBundle({ moduleKey: "m", context: one })])
    expect(a).toBe(b)
    expect(resolve).toHaveBeenCalledTimes(1)
  })

  it("does not remember a failure", async () => {
    let fail = true
    const resolve = vi.fn(async () => { if (fail) throw new Error("down"); return { ok: true } as never })
    const wrapped = withRequestScopedAbacBundle(deps(resolve))
    const one = context()
    await expect(wrapped.resolveAbacBundle({ moduleKey: "m", context: one })).rejects.toThrow("down")
    fail = false
    await expect(wrapped.resolveAbacBundle({ moduleKey: "m", context: one })).resolves.toEqual({ ok: true })
    expect(resolve).toHaveBeenCalledTimes(2)
  })

  it("keeps two dependency sets that share a context apart", async () => {
    const one = context()
    const first = withRequestScopedAbacBundle(deps(async () => "first" as never))
    const second = withRequestScopedAbacBundle(deps(async () => "second" as never))
    expect(await first.resolveAbacBundle({ moduleKey: "m", context: one })).toBe("first")
    expect(await second.resolveAbacBundle({ moduleKey: "m", context: one })).toBe("second")
  })

  it("forgets what a request resolved when asked, so a read-back after a commit asks again", async () => {
    const resolve = vi.fn(async () => ({}) as never)
    const wrapped = withRequestScopedAbacBundle(deps(resolve))
    const one = context()
    await wrapped.resolveAbacBundle({ moduleKey: "m", context: one })
    forgetRequestAbacBundles(one)
    await wrapped.resolveAbacBundle({ moduleKey: "m", context: one })
    expect(resolve).toHaveBeenCalledTimes(2)
    expect(() => forgetRequestAbacBundles(undefined as never)).not.toThrow()
  })

  it("is the same wrapper for the same dependencies, and keeps their own keys and prototype visible to checks", () => {
    class Deps { assertValidCsrf() { return undefined } resolveAbacBundle = async () => null; ownerAuthority = false }
    const original = new Deps() as unknown as FrameworkAdapterDeps
    const wrapped = withRequestScopedAbacBundle(original)
    expect(withRequestScopedAbacBundle(original)).toBe(wrapped)
    expect(Object.hasOwn(wrapped, "ownerAuthority")).toBe(true)
    expect(Object.getPrototypeOf(wrapped)).toBe(Object.getPrototypeOf(original))
    expect(typeof wrapped.assertValidCsrf).toBe("function")
  })

  it("passes a call without a context object straight to the host", async () => {
    const resolve = vi.fn(async () => null)
    const wrapped = withRequestScopedAbacBundle(deps(resolve))
    await wrapped.resolveAbacBundle({ moduleKey: "m", context: undefined as never })
    await wrapped.resolveAbacBundle({ moduleKey: "m", context: undefined as never })
    expect(resolve).toHaveBeenCalledTimes(2)
  })
})
