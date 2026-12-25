import { describe, expect, it } from "vitest"
import { redactPhi, redactPhiDeep } from "../redact"

describe("redactPhiDeep hardening", () => {
  it("treats a __proto__ key as data instead of changing the prototype", () => {
    const input = JSON.parse('{"__proto__":{"polluted":"alice@example.com"},"ok":1}') as unknown
    const result = redactPhiDeep(input) as Record<string, unknown>
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype)
    expect((result as { polluted?: unknown }).polluted).toBeUndefined()
    expect(Object.getOwnPropertyDescriptor(result, "__proto__")?.value).toEqual({ polluted: "[email redacted]" })
  })

  it("bounds depth and cycles", () => {
    const cyclic: Record<string, unknown> = { a: 1 }
    cyclic.self = cyclic
    expect((redactPhiDeep(cyclic) as Record<string, unknown>).self).toBe("[Redacted]")
    let deep: unknown = "x"
    for (let i = 0; i < 10_000; i++) deep = { n: deep }
    expect(() => redactPhiDeep(deep)).not.toThrow()
  })
})

describe("identifiers", () => {
  it("keeps a UUID whose digits look like a phone or card number, so the audit record names its resource", () => {
    for (const id of ["01a230d5-1280-7055-b210-555123456789", "12345678-1234-4123-8123-123456789012", "01A230D5-1280-7055-B210-555123456789"]) {
      expect(redactPhi(id)).toBe(id)
      expect(redactPhiDeep({ id })).toEqual({ id })
      expect(redactPhiDeep({ phone: id })).toEqual({ phone: "[Redacted]" })
    }
  })

  it("still redacts the number in anything that is not exactly a UUID", () => {
    expect(redactPhi("555123456789")).toBe("[phone redacted]")
    expect(redactPhi("b210-555123456789")).toBe("b210-[phone redacted]")
    expect(redactPhi("x01a230d5-1280-7055-b210-555123456789")).toContain("[phone redacted]")
    expect(redactPhi("01a230d5-1280-7055-b210-555123456789 555-123-4567")).toContain("[phone redacted]")
  })
})
