import { describe, expect, it } from "vitest"
import { defineEntity } from "../../entity"
import { defineBulk } from "../definition"

const descriptor = (name: string) => ({ name, primaryKey: "id" as const, tenantField: "tenantId" as const, versionField: "version" as const, fields: { id: { type: "string" as const }, tenantId: { type: "string" as const }, sku: { type: "string" as const }, name: { type: "string" as const }, version: { type: "number" as const } } })
const source = { moduleKey: "shop.items", entity: descriptor("plain_item") }
const imports = { mode: "create" as const, fields: ["sku", "name"], maxRows: 10, batchSize: 2, onError: "stop" as const }
const exports_ = { fields: ["sku"], maxRows: 10 }

describe("defineBulk", () => {
  it("freezes a definition with its defaults", () => {
    const bulk = defineBulk(source, { import: { ...imports, mode: "upsert", key: "sku", optional: ["name"] }, export: exports_ })
    expect(bulk.import).toMatchObject({ key: ["sku"], required: ["sku"], maxBytes: 100 * 1024 * 1024, maxRowBytes: 64 * 1024, maxErrors: 500 })
    expect(bulk.export).toMatchObject({ partRows: 5000, lifetimeMs: 86_400_000 })
    expect(Object.isFrozen(bulk) && Object.isFrozen(bulk.import)).toBe(true)
    // The part count is bounded, so large exports get larger parts.
    expect(defineBulk(source, { export: { fields: ["sku"], maxRows: 1_000_000, partRows: 1 } }).export!.partRows).toBe(5000)
  })

  it.each([
    [{}, "neither import nor export"],
    [{ other: 1 }, "unknown section"],
    [{ import: { ...imports, extra: 1 } }, "unknown import option"],
    [{ import: { ...imports, mode: "replace" } }, "import.mode"],
    [{ import: { ...imports, onError: "ignore" } }, "import.onError"],
    [{ import: { ...imports, fields: [] } }, "non-empty list"],
    [{ import: { ...imports, fields: ["sku", "sku"] } }, "twice"],
    [{ import: { ...imports, fields: ["nope"] } }, "unknown field"],
    [{ import: { ...imports, fields: ["sku", "id"] } }, "cannot import id"],
    [{ import: { ...imports, fields: ["tenantId"] } }, "cannot import tenantId"],
    [{ import: { ...imports, fields: ["version"] } }, "cannot import version"],
    [{ import: { ...imports, key: "sku" } }, "create mode"],
    [{ import: { ...imports, mode: "update" } }, "needs import.key"],
    [{ import: { ...imports, mode: "update", key: "version" } }, "needs import.key"],
    [{ import: { ...imports, mode: "update", key: "sku", optional: ["sku"] } }, "import.optional"],
    [{ import: { ...imports, maxRows: 0 } }, "import.maxRows"],
    [{ import: { ...imports, maxRows: 1_000_001 } }, "import.maxRows"],
    [{ import: { ...imports, batchSize: 501 } }, "import.batchSize"],
    [{ import: { ...imports, maxErrors: 801 } }, "import.maxErrors"],
    [{ export: { ...exports_, fields: ["nope"] } }, "unknown field"],
    [{ export: { ...exports_, maxRows: 1.5 } }, "export.maxRows"],
    [{ export: { ...exports_, lifetimeMs: 0 } }, "export.lifetimeMs"],
    [{ export: { ...exports_, extra: 1 } }, "unknown export option"],
  ])("refuses %j with a fix", (input, message) => {
    expect(() => defineBulk(source, input as never)).toThrow(message)
    expect(() => defineBulk(source, input as never)).toThrow("Fix:")
  })

  it("refuses an import of an entity that requires approval, by the definition, a copy or a hand-built descriptor", () => {
    const protectedEntity = defineEntity({
      moduleKey: "shop.prices", entity: descriptor("approved_item"), entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true },
      cache: false, audit: false, approval: "required", routes: { create: false, update: false, delete: false },
    } as never)
    const copies = [protectedEntity, { ...protectedEntity }, { moduleKey: "other", entity: JSON.parse(JSON.stringify(protectedEntity.entity)) as unknown }, { moduleKey: "other", entity: descriptor("approved_item") }]
    for (const copy of copies) expect(() => defineBulk(copy, { import: imports })).toThrow("requires approval")
    // Reading is not writing.
    expect(defineBulk(protectedEntity, { export: exports_ }).export).toBeDefined()
  })
})
