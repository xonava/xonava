import { describe, expect, it } from "vitest"
import { ConfigurationError, StaleClaimError } from "../errors"
import { FENCED_OUT, FENCING_KINDS, FencedOutError, createFencingToken, fenceCovers, fencingResource, fencingResourceKind, fencingTokensEqual, isFencingToken } from "../fencing"

const fence = createFencingToken(fencingResource("job", "j1"), "w1", "tok-1")

describe("fencing resources", () => {
  it("names exactly the six component kinds", () => {
    expect([...FENCING_KINDS]).toEqual(["job", "workflow", "schedule", "inbox", "outbox", "lease"])
  })

  it("prefixes the kind and percent-encodes every part, so parts cannot forge another resource", () => {
    expect(fencingResource("job", "j1")).toBe("job:j1")
    expect(fencingResource("inbox", "s", "c", "m")).toBe("inbox:s:c:m")
    expect(fencingResource("job", "a:b")).not.toBe(fencingResource("job", "a", "b"))
    expect(fencingResource("job", "a:b")).toBe("job:a%3Ab")
    expect(fencingResource("workflow", "j1")).not.toBe(fencingResource("job", "j1"))
    expect(() => fencingResource("job")).toThrow("A fencing resource needs at least one identifying part")
  })

  it("names the kind of a resource and nothing for a foreign string", () => {
    for (const kind of FENCING_KINDS) expect(fencingResourceKind(fencingResource(kind, "x"))).toBe(kind)
    expect(fencingResourceKind("nonsense:x")).toBeNull()
    expect(fencingResourceKind("job")).toBeNull()
    expect(fencingResourceKind("")).toBeNull()
  })
})

describe("createFencingToken and isFencingToken", () => {
  it("creates a frozen token and refuses empty, non-string and oversized fields", () => {
    expect(fence).toEqual({ resource: "job:j1", owner: "w1", token: "tok-1" })
    expect(Object.isFrozen(fence)).toBe(true)
    expect(() => createFencingToken("", "w", "t")).toThrow("Fencing token resource must be a string of 1 to 2048 characters")
    expect(() => createFencingToken("r", "", "t")).toThrow("Fencing token owner must be a string of 1 to 2048 characters")
    expect(() => createFencingToken("r", "w", "")).toThrow("Fencing token token must be a string of 1 to 2048 characters")
    expect(() => createFencingToken("r", "", "t")).toThrow(ConfigurationError)
    expect(() => createFencingToken("r", "w", "")).toThrow(ConfigurationError)
    expect(() => createFencingToken("r", "w", 5 as never)).toThrow(ConfigurationError)
    expect(() => createFencingToken("r", "w", "t".repeat(2049))).toThrow(ConfigurationError)
    expect(createFencingToken("r", "w", "t".repeat(2048)).token).toHaveLength(2048)
  })

  it("recognises the shape only", () => {
    expect(isFencingToken(fence)).toBe(true)
    for (const bad of [null, undefined, "tok", 1, {}, { resource: "r", owner: "o" }, { resource: "r", owner: "", token: "t" }, { resource: 1, owner: "o", token: "t" }]) expect(isFencingToken(bad)).toBe(false)
  })
})

describe("fencingTokensEqual", () => {
  it("is exact on all three fields, with no prefix or case matching", () => {
    expect(fencingTokensEqual(fence, { ...fence })).toBe(true)
    expect(fencingTokensEqual(fence, { ...fence, resource: "job:j2" })).toBe(false)
    expect(fencingTokensEqual(fence, { ...fence, owner: "w2" })).toBe(false)
    expect(fencingTokensEqual(fence, { ...fence, token: "tok-2" })).toBe(false)
    expect(fencingTokensEqual(fence, { ...fence, token: "tok-" })).toBe(false)
    expect(fencingTokensEqual(fence, { ...fence, token: "tok-1x" })).toBe(false)
    expect(fencingTokensEqual(fence, { ...fence, token: "TOK-1" })).toBe(false)
    expect(fencingTokensEqual({ ...fence, token: "tok-1x" }, fence)).toBe(false)
    expect(fencingTokensEqual(fence, { ...fence, owner: "W1" })).toBe(false)
  })
})

describe("fenceCovers", () => {
  it("accepts a fence only for exactly the resource it was granted for", () => {
    expect(fenceCovers(fence, "job", "j1")).toBe(true)
    expect(fenceCovers(fence, "job", "j2")).toBe(false)
    expect(fenceCovers(fence, "workflow", "j1")).toBe(false)
    expect(fenceCovers(fence, "job", "j1", "extra")).toBe(false)
    expect(fenceCovers(undefined as never, "job", "j1")).toBe(false)
    expect(fenceCovers({ resource: "job:j1", owner: "", token: "t" }, "job", "j1")).toBe(false)
  })
})

describe("FencedOutError", () => {
  it("is a StaleClaimError with the STALE_CLAIM code and names the resource", () => {
    const error = new FencedOutError(undefined, "job:j1")
    expect(error).toBeInstanceOf(StaleClaimError)
    expect(error.code).toBe("STALE_CLAIM")
    expect(error.name).toBe("FencedOutError")
    expect(error.message).toBe("Fencing token is stale, belongs to another owner or resource, or its lease has expired")
    expect(error.resource).toBe("job:j1")
    expect(error.details).toEqual({ resource: "job:j1" })
    expect(new FencedOutError("x").resource).toBeUndefined()
    expect(new FencedOutError("x").details).toBeUndefined()
    expect(new FencedOutError("x", "r", { a: 1 }).details).toEqual({ a: 1 })
    expect(FENCED_OUT).toBe("fenced-out")
  })
})
