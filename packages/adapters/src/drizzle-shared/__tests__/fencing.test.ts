import { describe, expect, it } from "vitest"
import { coveringFence } from "../fencing"
import { jobFence } from "./fenceFixtures"

describe("coveringFence", () => {
  it("returns the fence only for exactly the resource it was granted for", () => {
    const fence = jobFence("j1", "w1", "tok")
    expect(coveringFence(fence, "job", "j1")).toBe(fence)
    expect(coveringFence(fence, "job", "j2")).toBeNull()
    expect(coveringFence(fence, "workflow", "j1")).toBeNull()
    expect(coveringFence(fence, "schedule", "j1")).toBeNull()
  })

  it("treats a missing or malformed fence as foreign", () => {
    for (const bad of [null, undefined, { resource: "job:j1", owner: "", token: "t" }, { resource: "job:j1", owner: "w", token: "" }, "tok" as never]) expect(coveringFence(bad, "job", "j1")).toBeNull()
  })
})
