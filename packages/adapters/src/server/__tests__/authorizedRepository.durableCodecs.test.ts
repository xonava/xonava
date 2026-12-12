import { describe, expect, it } from "vitest"
import { Predicate, bindAbacSecurityDigest, createAbacAuthorizer, evaluatePredicate, type PredicateNode } from "@xonava/core/domain"
import type { VersionedEntityDescriptor, VersionedRepository } from "@xonava/core/persistence"
import type { DurableCodec } from "@xonava/core/serialization"
import { createAuthorizedRepository } from "../authorizedRepository"

const cents: DurableCodec<bigint, string> = { key: "cents", encode: (value) => String(value).padStart(6, "0"), decode: (value) => BigInt(String(value)), preserves: { equality: true, order: true } }
interface Row { id: string; tenantId: string; price: bigint | string; version: number; [key: string]: unknown }
const entity = {
  name: "doc", primaryKey: "id", tenantField: "tenantId", versionField: "version",
  fields: { id: { type: "string" }, tenantId: { type: "string" }, price: { type: "custom", durableCodec: "cents" }, version: { type: "number" } },
  durableCodecs: { cents: cents as DurableCodec },
} as unknown as VersionedEntityDescriptor<Row>

describe("authorized repository over a codec entity", () => {
  it("speaks the encoded (wire) form: it reads domain rows from the repository and returns them encoded", async () => {
    // The backing repository is the adapter's: it holds domain values and takes the encoded predicate literals after its own conversion.
    const stored: Row[] = [{ id: "1", tenantId: "t1", price: 5n, version: 1 }]
    const unused = () => Promise.reject(new Error("not used"))
    const backing = {
      findById: async (id: string) => stored.find((row) => row.id === id) ?? null,
      findMany: async (options?: { filter?: PredicateNode }) => ({ rows: stored.filter((row) => !options?.filter || evaluatePredicate({ ...row, price: String(row.price).padStart(6, "0") }, options.filter)), rowCount: 1, page: 1, pageSize: 10 }),
      insert: unused, findOneWhere: unused, update: unused, updateOneWhere: unused, updateOneWhereReturning: unused, delete: unused, deleteWhere: unused,
    } as unknown as VersionedRepository<Row, string>
    const bundle = await bindAbacSecurityDigest({ mode: "tenant", moduleKey: "docs", context: { tenantId: "t1" }, defaultEffect: "deny", fieldCatalog: {},
      policies: [{
        source: { policyId: "allow", scopeType: "tenant_default" }, moduleKey: "docs", effect: "allow", priority: 1,
        payload: { actions: ["read", "create"], capabilities: [], conditions: { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } } },
        compiledConditions: Predicate.isNotNull("id"),
      }] })
    const repository = createAuthorizedRepository({ repository: backing, entity, authorizer: createAbacAuthorizer(bundle), bundle, structuralScope: Predicate.eq("tenantId", "t1") })
    expect(await repository.findById("1")).toMatchObject({ id: "1", price: "000005" })
    expect((await repository.findMany()).rows[0]).toMatchObject({ price: "000005" })
  })
})
