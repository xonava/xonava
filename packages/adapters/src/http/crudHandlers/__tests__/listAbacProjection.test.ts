import { describe, expect, it } from "vitest"
import type { NormalizedAbacPolicy } from "@xonava/core/domain"
import { Predicate } from "@xonava/core/domain"
import { resolveListAbacProjection, type ListAbacProjectionArgs } from "../listAbacProjection"

const policy = (when: unknown): NormalizedAbacPolicy => ({
  source: { policyId: "p", scopeType: "tenant_default" }, moduleKey: "m", effect: "allow", priority: 1,
  payload: { actions: ["read"], capabilities: [], conditions: { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } }, fieldAccess: { read: { secret: "mask" } } },
  compiledConditions: when as never,
})
const columns = { id: {}, version: {}, title: {}, secret: {}, status: {}, authorId: {}, body: {} }
const base = (over: Partial<ListAbacProjectionArgs> = {}): ListAbacProjectionArgs => ({
  config: { abacProjection: "pushdown" }, policies: [policy(Predicate.eq("status", "open"))], moduleKey: "m", columns, primaryKey: "id", versionField: "version",
  requested: ["title"], cursorSortFields: [], includeKeys: [], hasProjectResult: false, ...over,
})

describe("resolveListAbacProjection", () => {
  it("is the requested fields, the key, the version and the policy columns", () => {
    expect(resolveListAbacProjection(base())).toEqual(["id", "status", "title", "version"])
  })

  it("adds cursor sort fields, include keys and declared hook reads", () => {
    expect(resolveListAbacProjection(base({ cursorSortFields: ["secret"], includeKeys: ["authorId"] }))).toEqual(["authorId", "id", "secret", "status", "title", "version"])
    expect(resolveListAbacProjection(base({ hasProjectResult: true, config: { abacProjection: "pushdown", projectResultReads: ["body"] } }))).toEqual(["body", "id", "status", "title", "version"])
  })

  it("leaves out the version when the entity has none", () => {
    expect(resolveListAbacProjection(base({ versionField: undefined }))).toEqual(["id", "status", "title"])
  })

  it.each([
    ["no declaration", { config: undefined }],
    ["the default mode", { config: {} }],
    ["full", { config: { abacProjection: "full" as const } }],
    ["a mode that is not exactly pushdown", { config: { abacProjection: "pushdown " as never } }],
    ["a truthy non-string mode", { config: { abacProjection: true as never } }],
    ["a cast upper-case mode", { config: { abacProjection: "PUSHDOWN" as never } }],
    ["no bundle", { policies: undefined }],
    ["no requested fields", { requested: undefined }],
    ["an unresolvable cursor sort", { cursorSortFields: undefined }],
    ["a hook that declares nothing", { hasProjectResult: true }],
    ["a hook whose reads are declared as something else", { hasProjectResult: true, config: { abacProjection: "pushdown" as const, projectResultReads: undefined } }],
    ["a requested name that is not a column", { requested: ["title", "ghost"] }],
    ["a key that is not a column", { primaryKey: "ghost" }],
    ["an include key that is not a column", { includeKeys: ["ghost"] }],
    ["a hook read that is not a column", { hasProjectResult: true, config: { abacProjection: "pushdown" as const, projectResultReads: ["ghost"] } }],
    ["a condition that is not a predicate", { policies: [policy({ kind: "mystery" })] }],
    ["a condition on a name that is not a column", { policies: [policy(Predicate.eq("ghost", 1))] }],
  ])("reads full rows for %s", (_label, over) => {
    expect(resolveListAbacProjection(base(over as Partial<ListAbacProjectionArgs>))).toBeUndefined()
  })

  it("ignores hook reads when there is no hook", () => {
    expect(resolveListAbacProjection(base({ config: { abacProjection: "pushdown", projectResultReads: ["body"] } }))).toEqual(["id", "status", "title", "version"])
  })

  it("is not widened by a spread or JSON-round-tripped declaration or policies", () => {
    const config = { abacProjection: "pushdown" as const }
    expect(resolveListAbacProjection(base({ config: { ...config } }))).toEqual(resolveListAbacProjection(base({ config })))
    const policies = JSON.parse(JSON.stringify([policy(Predicate.eq("status", "open"))])) as NormalizedAbacPolicy[]
    expect(resolveListAbacProjection(base({ policies }))).toEqual(["id", "status", "title", "version"])
  })
})
