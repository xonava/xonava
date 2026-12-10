import { describe, expect, it } from "vitest"
import { ValidationError } from "../../domain/errors"
import { includeTargets, parseIncludeParameter, resolveIncludePlan, MAX_INCLUDE_PARAMETER_BYTES, MAX_INCLUDE_PARAMETER_PATHS } from "../includePlan"
import { includeGraph } from "./includeFixture"

describe("parseIncludeParameter", () => {
  it("parses a comma-separated list of dotted paths and freezes it", () => {
    const paths = parseIncludeParameter("org,posts.author")
    expect(paths).toEqual(["org", "posts.author"])
    expect(Object.isFrozen(paths)).toBe(true)
  })

  it.each([
    [""], [","], ["org,"], [",org"], ["org,,posts"], ["org,org"], [" org"], ["org "], ["Org"], ["org..x"], [".org"], ["org."], ["1org"],
    ["org;posts"], ["org/posts"], ["__proto__.x"], ["org-posts"], ["org\n"],
  ])("refuses %j", (raw) => {
    expect(() => parseIncludeParameter(raw)).toThrow(ValidationError)
  })

  it("refuses a non-string value", () => {
    expect(() => parseIncludeParameter(undefined as never)).toThrow(ValidationError)
    expect(() => parseIncludeParameter(["org"] as never)).toThrow(ValidationError)
  })

  it("bounds the byte length and the number of paths", () => {
    expect(() => parseIncludeParameter("a".repeat(MAX_INCLUDE_PARAMETER_BYTES + 1))).toThrow(/maximum length/)
    expect(parseIncludeParameter(Array.from({ length: MAX_INCLUDE_PARAMETER_PATHS }, (_, index) => `a${index}`).join(","))).toHaveLength(MAX_INCLUDE_PARAMETER_PATHS)
    expect(() => parseIncludeParameter(Array.from({ length: MAX_INCLUDE_PARAMETER_PATHS + 1 }, (_, index) => `a${index}`).join(","))).toThrow(/too many/)
    // Multi-byte characters count by bytes, not characters, and are outside the path grammar anyway.
    expect(() => parseIncludeParameter("é".repeat(300))).toThrow(ValidationError)
  })
})

describe("resolveIncludePlan", () => {
  it("builds the tree, adds ancestors, and reports paths, depth and relation count", () => {
    const { user } = includeGraph()
    const plan = resolveIncludePlan(user, "detail", ["posts.author"])
    expect(plan.paths).toEqual(["posts", "posts.author"])
    expect(plan.depth).toBe(2)
    expect(plan.relationCount).toBe(2)
    expect(plan.nodes.map((node) => node.name)).toEqual(["posts"])
    expect(plan.nodes[0]!.children.map((node) => node.path)).toEqual(["posts.author"])
    expect(plan.nodes[0]).toMatchObject({ kind: "one-to-many", localKey: "id", targetKey: "authorId" })
    expect(plan.root).toBe(user)
    expect(Object.isFrozen(plan)).toBe(true)
    expect(Object.isFrozen(plan.nodes[0])).toBe(true)
    expect(Object.isFrozen(plan.nodes[0]!.children)).toBe(true)
  })

  it("sorts sibling relations so the same request always plans the same tree", () => {
    const { user } = includeGraph()
    expect(resolveIncludePlan(user, "list", ["posts", "org"]).nodes.map((node) => node.name)).toEqual(["org", "posts"])
  })

  it("refuses a path outside the route's allowlist without saying which relations exist", () => {
    const { user } = includeGraph({ userIncludes: ["org"] })
    try {
      resolveIncludePlan(user, "detail", ["posts"])
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError)
      expect((error as Error).message).not.toContain("posts")
    }
    expect(() => resolveIncludePlan(user, "detail", ["org.posts"])).toThrow(ValidationError)
    expect(() => resolveIncludePlan(user, "detail", ["constructor"])).toThrow(ValidationError)
    expect(() => resolveIncludePlan(user, "detail", ["__proto__"])).toThrow(ValidationError)
  })

  it("refuses every include on a route with no allowlist", () => {
    const { post } = includeGraph()
    expect(() => resolveIncludePlan(post, "detail", ["author"])).toThrow(ValidationError)
  })

  it("resolves an empty request to an empty tree", () => {
    const plan = resolveIncludePlan(includeGraph().user, "list", [])
    expect(plan.nodes).toEqual([])
    expect(plan.paths).toEqual([])
    expect(plan.depth).toBe(0)
  })

  it("enforces the relation budget across the whole tree, ancestors included", () => {
    const { user } = includeGraph({ limits: { maxRelations: 2 } })
    expect(resolveIncludePlan(user, "detail", ["org", "posts"]).relationCount).toBe(2)
    expect(() => resolveIncludePlan(user, "detail", ["org", "posts.author"])).toThrow(/number of relations/)
  })

  it("enforces the depth budget", () => {
    const { user } = includeGraph({ limits: { maxDepth: 2 }, userIncludes: ["posts", "posts.author"] })
    expect(resolveIncludePlan(user, "detail", ["posts.author"]).depth).toBe(2)
  })

  it("rejects a request for the same path twice only at the parser, not the planner", () => {
    const { user } = includeGraph()
    expect(resolveIncludePlan(user, "detail", ["org", "org"]).relationCount).toBe(1)
  })
})

describe("cyclic relations", () => {
  it("allows a cycle only as far as the explicit allowlist and depth budget go", () => {
    const { user } = includeGraph({ limits: { maxDepth: 3 }, userIncludes: ["posts", "posts.author", "posts.author.posts"] })
    expect(resolveIncludePlan(user, "detail", ["posts.author.posts"]).depth).toBe(3)
    expect(() => resolveIncludePlan(user, "detail", ["posts.author.posts.author"])).toThrow(ValidationError)
  })

  it("lists each distinct target once, including the cycle's entry", () => {
    const { user, post, organization } = includeGraph()
    expect(new Set(includeTargets(user, "detail"))).toEqual(new Set([organization, post, user]))
    expect(includeTargets(user, "detail")).toHaveLength(3)
  })
})

describe("messages and grammar boundaries", () => {
  it.each([
    ["", /must not be empty/], [undefined, /must not be empty/], ["a,a", /twice/], ["a,", /comma-separated list of relation paths/], ["A", /comma-separated list of relation paths/],
  ])("says why %j is refused", (raw, message) => {
    expect(() => parseIncludeParameter(raw as never)).toThrow(message)
  })

  it("accepts exactly the maximum byte length and names of 64 characters, and refuses 65", () => {
    const name = `a${"b".repeat(63)}`
    expect(parseIncludeParameter(name)).toEqual([name])
    expect(() => parseIncludeParameter(`${name}b`)).toThrow(/comma-separated/)
    expect(parseIncludeParameter(`${name}.${name}`)).toEqual([`${name}.${name}`])
    expect(() => parseIncludeParameter(`${name}.${name}b`)).toThrow(/comma-separated/)
    expect(() => parseIncludeParameter(`${name}b.${name}`)).toThrow(/comma-separated/)
    const exact = Array.from({ length: 16 }, (_, index) => `${"a".repeat(28)}${String(index).padStart(2, "0")}`).join(",")
    expect(exact.length).toBe(16 * 30 + 15)
    expect(parseIncludeParameter(exact)).toHaveLength(16)
  })

  it("accepts a path of 512 bytes exactly and refuses 513", () => {
    const segment = `a${"b".repeat(63)}`
    const path = (count: number) => Array.from({ length: count }, () => segment).join(".")
    // Eight segments of 64 characters and seven dots are 519 bytes: split into paths of at most 512 bytes in total.
    const raw = `${path(4)},${path(3)}`
    expect(new TextEncoder().encode(raw).byteLength).toBe(4 * 64 + 3 + 1 + 3 * 64 + 2)
    expect(parseIncludeParameter(raw)).toHaveLength(2)
    const exactly = `${path(4)},${path(3)}.${"c".repeat(MAX_INCLUDE_PARAMETER_BYTES - (4 * 64 + 3 + 1 + 3 * 64 + 2) - 1)}`
    expect(new TextEncoder().encode(exactly).byteLength).toBe(MAX_INCLUDE_PARAMETER_BYTES)
    expect(parseIncludeParameter(exactly)).toHaveLength(2)
    expect(() => parseIncludeParameter(`${exactly}c`)).toThrow(/maximum length/)
  })

  it("explains an unavailable relation and plans the same tree whatever order the allowlist lists its paths in", () => {
    const { user } = includeGraph({ userIncludes: ["posts.author", "posts", "org"] })
    expect(() => resolveIncludePlan(user, "list", ["nope"])).toThrow(/not available on this route/)
    const plan = resolveIncludePlan(user, "list", ["posts.author", "org"])
    expect(plan.paths).toEqual(["org", "posts", "posts.author"])
    expect(plan.nodes.map((node) => node.path)).toEqual(["org", "posts"])
    expect(plan.nodes[1]!.children.map((node) => node.path)).toEqual(["posts.author"])
    expect(resolveIncludePlan(user, "list", ["org", "posts.author"]).paths).toEqual(plan.paths)
  })

  it("reports the relation budget with its own message", () => {
    const { user } = includeGraph({ limits: { maxRelations: 1 } })
    expect(() => resolveIncludePlan(user, "list", ["org", "posts"])).toThrow(/maximum number of relations/)
    expect(resolveIncludePlan(user, "list", ["org"]).relationCount).toBe(1)
  })

  it("does not nest a deeper node under a shallower sibling that merely shares a prefix", () => {
    const { user } = includeGraph()
    const plan = resolveIncludePlan(user, "list", ["org", "posts", "posts.author"])
    expect(plan.nodes.find((node) => node.path === "org")!.children).toEqual([])
    expect(plan.nodes).toHaveLength(2)
  })
})
