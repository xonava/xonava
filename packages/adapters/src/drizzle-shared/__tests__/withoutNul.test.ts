import { describe, expect, it } from "vitest"
import { withoutNul } from "../withoutNul"

describe("withoutNul", () => {
  it("replaces every U+0000 and leaves other text as it is", () => {
    expect(withoutNul("a\u0000b\u0000")).toBe("a\uFFFDb\uFFFD")
    expect(withoutNul("a\u0001b")).toBe("a\u0001b")
  })
})
