import { describe, expect, it } from "vitest"
import { assertRevealableAuditFields, classifyAuditValue, defaultAuditSanitizer, revealingAuditSanitizer, sanitizeAuditValue, type AuditFieldClassifications } from "../durability/audit"
import { compileEntity } from "../../entity/compileEntity"
import { defineEntity } from "../../entity/defineEntity"

const reveal: AuditFieldClassifications = { legalName: "reveal", profile: "reveal", rates: "reveal" }
const run = (value: unknown, classifications = reveal, sanitizer?: (value: unknown) => unknown, limits?: { maxNodes: number; maxDepth: number }) =>
  JSON.parse(JSON.stringify(sanitizeAuditValue(value, { classifications, sanitizer, limits })))

describe("audit classification reveal", () => {
  it("keeps the named top-level field, nested objects and arrays, and dates", () => {
    const at = new Date("2026-04-01T00:00:00.000Z")
    expect(run({ legalName: "Acme 2026-04-01", profile: { address: "1 High St", since: at, bad: new Date("x") }, rates: [{ note: "a@example.test", from: "2026-01-01" }], email: "a@example.test", memo: "from 2026-01-01" })).toEqual({
      legalName: "Acme 2026-04-01", profile: { address: "1 High St", since: at.toISOString(), bad: "[unavailable]" }, rates: [{ note: "a@example.test", from: "2026-01-01" }], email: "[redacted]", memo: "from [redacted]",
    })
  })

  it("still redacts nested credential keys and applies nested mask and omit", () => {
    const nested = { password: "p", passphrase: "p", clientSecret: "s", accessToken: "t", api_key: "k", authorization: "a", cardNumber: "c", ssn: "n", privateKey: "k", credentials: "c", kept: "v", hidden: "h", dropped: "d" }
    const out = run({ profile: { list: [nested] } }, { profile: "reveal", hidden: "mask", dropped: "omit" }) as { profile: { list: Record<string, string>[] } }
    const item = out.profile.list[0]!
    expect(item.kept).toBe("v")
    expect(item.hidden).toBe("[masked]")
    expect(item).not.toHaveProperty("dropped")
    for (const key of Object.keys(nested).slice(0, 10)) expect(item[key], key).toBe("[redacted]")
  })

  it("reveals only at the top level, and never a credential name even if declared", () => {
    expect(run({ other: { legalName: "x" }, apiKey: "k" }, { legalName: "reveal", apiKey: "reveal" })).toEqual({ other: { legalName: "[redacted]" }, apiKey: "[redacted]" })
  })

  it("keeps the size limits", () => {
    expect(run({ rates: [1, 2, 3, 4] }, reveal, undefined, { maxNodes: 4, maxDepth: 8 })).toEqual({ rates: [1, 2, "[truncated]"] })
    expect(run({ profile: { a: { b: 1 } } }, reveal, undefined, { maxNodes: 50, maxDepth: 2 })).toEqual({ profile: { a: { b: "[truncated]" } } })
  })

  it("does not read an accessor under a revealed field, and classification alone redacts nothing", () => {
    const hidden = Object.defineProperty({}, "a", { enumerable: true, get: () => { throw new Error("read") } })
    expect(run({ profile: hidden })).toEqual({ profile: { a: "[unavailable]" } })
    expect(classifyAuditValue({ at: "2026-01-01" }, { at: "include" })).toEqual({ at: "2026-01-01" })
    expect(run({ rates: [[[1]]] }, reveal, undefined, { maxNodes: 50, maxDepth: 3 })).toEqual({ rates: [[["[truncated]"]]] })
  })

  it("leaves the default behaviour and include unchanged", () => {
    const value = { legalName: "x", at: "2026-01-01" }
    expect(run(value, { legalName: "include" })).toEqual({ legalName: "[redacted]", at: "[redacted]" })
    expect(sanitizeAuditValue(value, {})).toEqual(defaultAuditSanitizer(value))
    expect(classifyAuditValue({ at: new Date(0) }, { at: "include" })).toEqual({ at: {} })
  })

  it("lets an application sanitizer redact a revealed field, and restores it only after a framework sanitizer", () => {
    const erase = (value: unknown) => Object.fromEntries(Object.keys(value as object).map((key) => [key, "x"]))
    const value = { legalName: "Acme", other: "o" }
    expect(run(value, reveal, erase)).toEqual({ legalName: "x", other: "x" })
    expect(run(value, reveal, revealingAuditSanitizer(erase))).toEqual({ legalName: "Acme", other: "x" })
    expect(run(value, { other: "mask" }, revealingAuditSanitizer(erase))).toEqual({ legalName: "x", other: "x" })
    expect(sanitizeAuditValue(["Acme"], { classifications: reveal, sanitizer: revealingAuditSanitizer(() => "gone") })).toBe("gone")
    expect(sanitizeAuditValue("t", { classifications: reveal, sanitizer: revealingAuditSanitizer(() => "gone") })).toBe("gone")
    expect(sanitizeAuditValue(null, { classifications: reveal, sanitizer: revealingAuditSanitizer(() => null) })).toBeNull()
    expect(run({ other: "o" }, reveal, revealingAuditSanitizer(erase))).toEqual({ other: "x" })
  })

  it("refuses credential names", () => {
    for (const field of ["password", "passwd", "clientSecret", "refreshToken", "apiKey", "api_key", "authHeader", "cardNumber", "ssn", "privateKey", "credential"]) {
      expect(() => assertRevealableAuditFields({ [field]: "reveal" }, "Operation x"), field).toThrow(`Operation x declares audit classification "reveal" for "${field}"`)
      expect(() => assertRevealableAuditFields({ [field]: "mask" }, "Operation x")).not.toThrow()
    }
    expect(() => assertRevealableAuditFields({ legalName: "reveal" }, "o")).not.toThrow()
    expect(() => assertRevealableAuditFields(undefined, "o")).not.toThrow()
  })
})

describe("entity audit reveal", () => {
  const entity = (extra: { field?: Record<string, unknown>; name?: string; dataClassification?: Record<string, string>; audit?: "reveal" | "mask" }) => {
    const name = extra.name ?? "legalName"
    return defineEntity<Record<string, unknown>>({
      moduleKey: "tax",
      entity: { name: "profile", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, version: { type: "number" }, [name]: { type: "string", ...extra.field } } },
      entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false,
      dataClassification: extra.dataClassification ?? {},
      audit: { resource: "profile", fieldClassification: { [name]: extra.audit ?? "reveal" } },
      validation: { createBody: { parse: (v: unknown) => v }, updateBody: { parse: (v: unknown) => v }, idParams: { parse: (v: unknown) => v } },
    } as never)
  }
  const compiled = (definition: ReturnType<typeof entity>) => compileEntity(definition as never).compiledAudit.fieldClassification.legalName

  it("keeps reveal over a derived include, and lets a stricter treatment win", () => {
    expect(compiled(entity({}))).toBe("reveal")
    expect(compiled(entity({ dataClassification: { legalName: "internal" } }))).toBe("reveal")
    expect(compiled(entity({ audit: "mask", dataClassification: { legalName: "public" } }))).toBe("mask")
  })

  it("refuses reveal on confidential, restricted, encrypted and credential fields", () => {
    for (const classification of ["confidential", "restricted"]) {
      expect(() => compiled(entity({ dataClassification: { legalName: classification } })), classification).toThrow(/encrypted or classified/)
      expect(() => compiled(entity({ field: { classification } })), classification).toThrow(/encrypted or classified/)
    }
    expect(() => compiled(entity({ field: { encrypted: true } }))).toThrow(/encrypted or classified/)
    expect(() => compiled(entity({ name: "apiKey" }))).toThrow('Entity "profile" declares audit classification "reveal" for "apiKey"')
  })

  it("never lets an explicit include weaken a derived treatment, and compiles with audit off", () => {
    const looser = (classification: string) => compiled(entity({ audit: "include" as never, dataClassification: { legalName: classification } }))
    expect([looser("confidential"), looser("restricted")]).toEqual(["mask", "omit"])
    expect(() => compileEntity({ ...entity({}), audit: false } as never)).not.toThrow(TypeError)
  })
})
