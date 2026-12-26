import { beforeEach, describe, expect, it, vi } from "vitest"

const seen = vi.hoisted(() => ({ kind: "user", steps: [] as string[] }))
vi.mock("../crudHandlers/shared", async (original) => ({
  ...await original<object>(),
  normalizeCrudRequest: async () => { seen.steps.push("session"); return { identity: { actor: { kind: seen.kind, id: "u" }, subject: { kind: seen.kind, id: "u" } }, scope: { kind: "platform" }, scopeId: "s" } },
}))
import { admitRequest } from "../requestAdmission"

const admit = (bundle: unknown) => admitRequest({
  deps: { resolveAbacBundle: async () => { seen.steps.push("bundle"); return bundle } } as never, normalization: {} as never, routeKey: "r", moduleKey: "sales", action: "read",
  request: new Request("https://test.local/"), metadata: { requestId: "r", correlationId: "c" } as never,
  afterSession: async () => { seen.steps.push("csrf") }, clearsCache: false, rateLimitName: "n",
})
beforeEach(() => { seen.kind = "user"; seen.steps.length = 0 })

describe("admitRequest", () => {
  it("refuses an anonymous caller after the session and CSRF steps and before a permission is read", async () => {
    seen.kind = "anonymous"
    await expect(admit({})).rejects.toMatchObject({ name: "UnauthorizedError" })
    expect(seen.steps).toEqual(["session", "csrf"])
  })

  it("refuses a missing bundle and one the framework did not verify", async () => {
    await expect(admit(null)).rejects.toMatchObject({ name: "ForbiddenError" })
    const verified = { cacheScopeKey: "k", mode: "platform", moduleKey: "sales", context: {}, defaultEffect: "allow", policies: [], fieldCatalog: {}, securityDigest: "d" }
    for (const forged of [verified, { ...verified }, JSON.parse(JSON.stringify(verified))]) await expect(admit(forged)).rejects.toThrow()
    expect(seen.steps).toEqual(["session", "csrf", "bundle", "session", "csrf", "bundle", "session", "csrf", "bundle", "session", "csrf", "bundle"])
  })
})
