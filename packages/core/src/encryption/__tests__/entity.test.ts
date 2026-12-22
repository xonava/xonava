import { describe, expect, it } from "vitest"
import { z } from "zod"
import { ConfigurationError } from "../../domain/errors"
import { defineEntity } from "../../entity"
import { docEntity, type Doc } from "./support"

const define = (extra: Record<string, unknown> = {}) => defineEntity<Doc>({
  moduleKey: "enc.doc", entity: docEntity, entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true },
  durableCodecs: { json: { key: "json", encode: (value: unknown) => JSON.stringify(value), decode: (value: unknown) => JSON.parse(String(value)) as unknown, encodedSchema: { type: "string" } } },
  cache: false, audit: false, routes: { create: false, update: false, delete: false }, validation: { idParams: z.object({ id: z.string() }) },
  filterableColumns: ["name", "secret"], sortableColumns: ["name"], listDefaults: { sortColumn: "name" },
  ...extra,
} as never)

describe("defineEntity with encrypted fields", () => {
  it("accepts equality filtering through a blind index", () => {
    expect(() => define()).not.toThrow()
  })

  it.each([
    ["searchable", { searchableColumns: ["secret"] }, /"secret" cannot be searchable, because it is encrypted/],
    ["a searchable index", { searchableColumns: ["secretIndex"] }, /cannot be searchable, because it is a blind index/],
    ["sortable", { sortableColumns: ["secret"] }, /cannot be sortable/],
    ["filterable without an index", { entity: { ...docEntity, fields: { ...docEntity.fields, plain: { type: "string", encrypted: true } } }, filterableColumns: ["plain"] }, /declare a blindIndex for "plain"/],
    ["a filterable index column", { filterableColumns: ["secretIndex"] }, /filter on the encrypted field itself/],
    ["the default sort", { listDefaults: { sortColumn: "secret" } }, /default sort/],
    ["a cursor field", { pagination: { strategy: "cursor", uniqueFields: ["id", "secret"] } }, /part of a cursor/],
    ["a relation key", { relations: { other: { kind: "many-to-one", target: () => define(), localKey: "secret", targetKey: "id" } } }, /a relation key/],
    ["the entity scope", { entityScope: { kind: "owner", field: "secret" } }, /entity scope/],
    ["a response cache", { cache: { tag: "d", keyPrefix: "d" } }, /set cache: false/],
  ])("refuses %s", (_name, extra, message) => {
    expect(() => define(extra)).toThrow(message)
    expect(() => define(extra)).toThrow(ConfigurationError)
  })

  it("masks encrypted fields and omits blind indexes in audit records, whatever the entity declares", () => {
    const compiled = define({ audit: { resource: "doc", emitOn: ["create"], includeValues: true, readAudit: false, auditGuarantee: "atomic", fieldClassification: { secret: "include", secretIndex: "include", name: "include" } } })
    expect((compiled as unknown as { audit: { fieldClassification: Record<string, string> } }).audit.fieldClassification).toMatchObject({ secret: "mask", note: "mask", secretIndex: "omit", name: "include" })
  })
})
