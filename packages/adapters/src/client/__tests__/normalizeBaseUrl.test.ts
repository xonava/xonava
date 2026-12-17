import { describe, expect, it } from "vitest"
import { normalizeBaseUrl } from "../transport"

describe("normalizeBaseUrl", () => {
  it.each([
    ["https://api.example.com", "https://api.example.com"],
    ["https://api.example.com/", "https://api.example.com"],
    ["https://api.example.com///", "https://api.example.com"],
    ["https://api.example.com/v1//", "https://api.example.com/v1"],
    ["https://api.example.com//v1", "https://api.example.com//v1"],
    ["/", ""],
  ])("strips only the trailing slashes of %j", (baseUrl, expected) => {
    expect(normalizeBaseUrl({ baseUrl }, "createCrudClient")).toBe(expected)
  })

  it("refuses a missing or blank base URL", () => {
    expect(() => normalizeBaseUrl({ baseUrl: "  " }, "createCrudClient")).toThrow(/createCrudClient needs a baseUrl/)
    expect(() => normalizeBaseUrl({} as { baseUrl: string }, "createOperationClient")).toThrow(/createOperationClient needs a baseUrl/)
  })

  it("stays linear on a long run of slashes that is not at the end", () => {
    const baseUrl = `https://a${"/".repeat(200_000)}b`
    const started = performance.now()
    expect(normalizeBaseUrl({ baseUrl }, "createCrudClient")).toBe(baseUrl)
    expect(performance.now() - started).toBeLessThan(500)
  })
})
