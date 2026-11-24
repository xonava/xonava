import { describe, expect, it, vi } from "vitest"
import { createSchemaGuard } from "@xonava/core/bootstrap"
import { ConfigurationError } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import { CRUD } from "../crud"
import { canonicalRequestNormalization, trustedSession } from "./canonicalRequest"

type Person = { id: string; tenantId: string; name: string; version: number }
const schema = { parse: (value: unknown) => value } as never
const definition = defineEntity<Person>({
  moduleKey: "tenant.people",
  entity: { name: "person", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, version: { type: "number" } }, tenantField: "tenantId", versionField: "version" },
  entityScope: { kind: "tenant" },
  policy: { skipCapabilityCheck: true },
  validation: { createBody: schema, updateBody: schema },
})

function runtime() {
  return {
    adapterDeps: { assertValidCsrf: vi.fn(), resolveAbacBundle: vi.fn(), createIdempotencyPort: vi.fn() },
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: "tenant-1" }), "tenant.people"),
    scope: { scope: "tenant" as const },
    createPersistence: vi.fn(),
    getCacheAdapter: vi.fn(async () => ({} as never)),
  }
}

const behind = new ConfigurationError("PostgreSQL framework schema is missing reference migrations: 0006_schema_version (not recorded in public.xonava_schema_version)")
const requests = {
  list: (handlers: ReturnType<typeof CRUD>) => handlers.list(new Request("http://localhost/people")),
  detail: (handlers: ReturnType<typeof CRUD>) => handlers.detail(new Request("http://localhost/people/1"), { params: Promise.resolve({ id: "1" }) }),
  create: (handlers: ReturnType<typeof CRUD>) => handlers.create(new Request("http://localhost/people", { method: "POST", body: "{}" })),
  update: (handlers: ReturnType<typeof CRUD>) => handlers.update(new Request("http://localhost/people/1", { method: "PATCH", body: "{}" }), { params: Promise.resolve({ id: "1" }) }),
  delete: (handlers: ReturnType<typeof CRUD>) => handlers.delete(new Request("http://localhost/people/1", { method: "DELETE" }), { params: Promise.resolve({ id: "1" }) }),
}

describe("CRUD schemaGuard", () => {
  it.each(Object.entries(requests))("refuses %s before it touches persistence while the schema check fails, then runs once it passes", async (_name, call) => {
    const check = vi.fn(async () => { if (failing) throw behind })
    let failing = true
    const base = runtime()
    const handlers = CRUD(definition, { ...base, schemaGuard: createSchemaGuard({ datasourceKey: "primary", check }) })
    await expect(call(handlers)).rejects.toBe(behind)
    await expect(call(handlers)).rejects.toBe(behind)
    expect(check).toHaveBeenCalledTimes(2)
    expect(base.createPersistence).not.toHaveBeenCalled()
    expect(base.adapterDeps.assertValidCsrf).not.toHaveBeenCalled()
    failing = false
    const after = await call(handlers).then(() => undefined, (caught: unknown) => caught)
    expect(after).not.toBe(behind)
    await call(handlers).catch(() => undefined)
    expect(check).toHaveBeenCalledTimes(3)
  })

  it("does not wrap the handlers, or check anything, without a schemaGuard", async () => {
    const handlers = CRUD(definition, runtime())
    expect(Object.keys(handlers).sort()).toEqual(["create", "delete", "detail", "list", "update"])
  })

  it("rejects a schemaGuard that was not created by createSchemaGuard when CRUD() is built", () => {
    expect(() => CRUD(definition, { ...runtime(), schemaGuard: { assert: async () => undefined } as never })).toThrow(ConfigurationError)
  })
})
