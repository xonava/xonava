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
