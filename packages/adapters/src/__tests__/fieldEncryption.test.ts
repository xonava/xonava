import { describe, expect, it } from "vitest"
import { pgTable, text as pgText, integer as pgInteger, uniqueIndex, unique } from "drizzle-orm/pg-core"
import { mysqlTable, text as mysqlText, varchar, uniqueIndex as mysqlUniqueIndex } from "drizzle-orm/mysql-core"
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core"
import { z } from "zod"
import { ConfigurationError, PersistenceError, Predicate } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import { buildCrudIncludeConfig } from "../http/crudHandlers/includes"
import { createFrameworkWriteHandler } from "../http/createFrameworkWriteHandler"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization } from "../http/__tests__/canonicalRequest"
import { createFieldEncryption, createSecretFieldKeys, sealSemanticCommands } from "@xonava/core/encryption"
import { insertCommand, updateCommand, type EntityDescriptor, type PersistenceProvider } from "@xonava/core/persistence"
import { secretReference } from "@xonava/core/secrets"
import { createDrizzlePersistenceProvider as createPg, DrizzleEntityRegistry as PgRegistry } from "../drizzle-pg"
import { createDrizzlePersistenceProvider as createD1, DrizzleEntityRegistry as D1Registry } from "../drizzle-d1"
import { createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry } from "../drizzle-mysql"
import { planSemanticWrite } from "../drizzle-shared/semanticBatch"
import { withDurableAbacGuard } from "../http/durableAbac"
import { idempotencySealing, PLAIN_IDEMPOTENCY } from "../http/idempotencySealing"
import type { SerializedResponse } from "../http/idempotency"
import { internalRepositoryForDescriptor } from "../repository/dynamicRepository"
import { createSecretValue } from "../secrets"

const material = new Uint8Array(32).fill(3)
const encryption = createFieldEncryption({
  keys: createSecretFieldKeys({
    secrets: { resolve: async (reference) => createSecretValue({ value: material, version: reference.version ?? "1" }) },
    reference: (scope, version) => secretReference("memory", `${scope.purpose}-${scope.tenantId ?? "g"}`, version),
  }),
})

interface Person { id: string; tenantId: string; secret: string; secretIndex: string | null }
const descriptor = (unique = false): EntityDescriptor<Person> => ({
  name: "person", primaryKey: "id", tenantField: "tenantId",
  fields: { id: { type: "string" }, tenantId: { type: "string" }, secret: { type: "string", encrypted: { blindIndex: { field: "secretIndex", unique } } }, secretIndex: { type: "string", nullable: true } },
})
const plainPg = pgTable("person", { id: pgText("id").primaryKey(), tenantId: pgText("tenant_id").notNull(), secret: pgText("secret"), secretIndex: pgText("secret_index"), other: pgInteger("other") })
const columns = (table: { id: unknown; tenantId: unknown; secret: unknown; secretIndex: unknown }) => ({ id: table.id, tenantId: table.tenantId, secret: table.secret, secretIndex: table.secretIndex }) as never

describe("registration of a table with encrypted fields", () => {
  const registerPg = (table: any, unique = false, map = columns(table)) => () => new PgRegistry().register(descriptor(unique), table as typeof plainPg, map)
  const shape = () => ({ id: pgText("id").primaryKey(), tenantId: pgText("tenant_id").notNull(), secret: pgText("secret"), secretIndex: pgText("secret_index"), other: pgInteger("other") })

  it("accepts text columns, and a unique constraint on an index declared unique", () => {
    expect(registerPg(plainPg)).not.toThrow()
    expect(registerPg(pgTable("p", shape(), (t) => [uniqueIndex("u").on(t.tenantId, t.secretIndex)]), true)).not.toThrow()
  })

  it("refuses a column that is not text", () => {
    expect(registerPg(plainPg, false, { id: plainPg.id, tenantId: plainPg.tenantId, secret: plainPg.other, secretIndex: plainPg.secretIndex } as never)).toThrow(/"secret" must be a text column/)
    expect(registerPg(plainPg, false, { id: plainPg.id, tenantId: plainPg.tenantId, secret: plainPg.secret, secretIndex: plainPg.other } as never)).toThrow(/"secretIndex" must be a text column/)
  })

  it.each([
    ["a unique column", pgTable("p", { ...shape(), secret: pgText("secret").unique() })],
    ["a unique index", pgTable("p", shape(), (t) => [uniqueIndex("u").on(t.tenantId, t.secret)])],
    ["a unique constraint", pgTable("p", shape(), (t) => [unique("u").on(t.secret)])],
  ])("refuses %s on the encrypted column", (_name, table) => {
    expect(registerPg(table)).toThrow(/unique constraint on the encrypted field "secret"/)
  })

  it("refuses a unique constraint on an index not declared unique, in every dialect", () => {
    expect(registerPg(pgTable("p", shape(), (t) => [uniqueIndex("u").on(t.secretIndex)]))).toThrow(/not declared unique/)
    const lite = sqliteTable("p", { id: text("id").primaryKey(), tenantId: text("tenant_id"), secret: text("secret"), secretIndex: text("secret_index").unique(), other: integer("other") })
    expect(() => new D1Registry().register(descriptor(), lite, columns(lite))).toThrow(/not declared unique/)
    const my = mysqlTable("p", { id: varchar("id", { length: 50 }).primaryKey(), tenantId: varchar("tenant_id", { length: 50 }), secret: mysqlText("secret"), secretIndex: varchar("secret_index", { length: 100 }) }, (t) => [mysqlUniqueIndex("u").on(t.secretIndex)])
    expect(() => new DrizzleMySqlEntityRegistry().register(descriptor(), my, columns(my))).toThrow(/not declared unique/)
    expect(() => new DrizzleMySqlEntityRegistry().register(descriptor(true), my, columns(my))).not.toThrow()
  })
})

describe("providers", () => {
  const registry = () => new PgRegistry().register(descriptor(), plainPg, columns(plainPg))
  const stripped: EntityDescriptor<Person> = { ...descriptor(), fields: { ...descriptor().fields, secret: { type: "string" } } }

  it("declare the capability and refuse an entity they cannot protect", () => {
    const bare = createPg({ db: {} as never, registry: registry() })
    expect(bare.capabilities.fieldEncryption).toBeUndefined()
    expect(() => bare.repository(descriptor() as never)).toThrow(/without fieldEncryption/)
    const sealing = createPg({ db: {} as never, registry: registry(), fieldEncryption: encryption })
    expect(sealing.capabilities.fieldEncryption).toBe(encryption)
    expect(() => sealing.repository(descriptor() as never)).not.toThrow()
    expect(() => sealing.repository(stripped as never)).toThrow(/other encrypted fields/)
    const d1Table = sqliteTable("person", { id: text("id").primaryKey(), tenantId: text("tenant_id"), secret: text("secret"), secretIndex: text("secret_index") })
    const d1 = createD1({ db: {} as never, registry: new D1Registry().register(descriptor(), d1Table, columns(d1Table)), fieldEncryption: encryption })
    expect(d1.capabilities.fieldEncryption).toBe(encryption)
    expect(() => d1.repository(stripped as never)).toThrow(/other encrypted fields/)
    const myTable = mysqlTable("person", { id: varchar("id", { length: 50 }).primaryKey(), tenantId: varchar("tenant_id", { length: 50 }), secret: mysqlText("secret"), secretIndex: varchar("secret_index", { length: 100 }) })
    const my = createDrizzleMySqlPersistenceProvider({ db: {} as never, registry: new DrizzleMySqlEntityRegistry().register(descriptor(), myTable, columns(myTable)), fieldEncryption: encryption })
    expect(my.capabilities.fieldEncryption).toBe(encryption)
    expect(() => my.repository(stripped as never)).toThrow(/other encrypted fields/)
  })

  it("never writes or compares an encrypted field in a prepared D1 statement", () => {
    const table = sqliteTable("person", { id: text("id").primaryKey(), tenantId: text("tenant_id"), secret: text("secret"), secretIndex: text("secret_index") })
    const provider = createD1({ db: { batch: async () => [], insert: () => ({ values: () => ({}) }), update: () => ({ set: () => ({ where: () => ({}) }) }), delete: () => ({ where: () => ({}) }) } as never, registry: new D1Registry().register(descriptor(), table, columns(table)), fieldEncryption: encryption }) as unknown as { createTenantScopedCommandEncoder(tenantId: string): { encode(command: unknown): unknown } }
    const encoder = provider.createTenantScopedCommandEncoder("t1")
    for (const values of [{ id: "a", secret: "x" }, { id: "a", secretIndex: "x" }]) expect(() => encoder.encode({ kind: "insert", entity: "person", values })).toThrow(/cannot write an encrypted field/)
    for (const field of ["secret", "secretIndex"]) expect(() => encoder.encode({ kind: "delete", entity: "person", filter: Predicate.eq(field, "x") })).toThrow(/cannot compare an encrypted field/)
  })

  it("refuses an encrypted entity through a provider that does not encrypt", () => {
    const provider = (capabilities: object) => ({ capabilities, repository: () => ({}) }) as unknown as PersistenceProvider
    expect(() => internalRepositoryForDescriptor(provider({}), descriptor() as never)).toThrow(/does not encrypt/)
    expect(() => internalRepositoryForDescriptor(provider({ fieldEncryption: encryption }), descriptor() as never)).not.toThrow()
    expect(() => internalRepositoryForDescriptor(provider({}), stripped as never)).not.toThrow()
  })

  it("plans a semantic write only from sealed values", async () => {
    const mapping = { table: plainPg, columnMap: columns(plainPg), entity: descriptor() as never }
    const ref = { name: "person", primaryKey: "id", tenantField: "tenantId", fields: ["id", "tenantId", "secret", "secretIndex"] }
    for (const secret of ["x", 1]) {
      expect(() => planSemanticWrite(insertCommand({ entity: ref, values: { id: "a", tenantId: "t1", secret } }), mapping as never, "postgres")).toThrow(/unsealed/)
      expect(() => planSemanticWrite(updateCommand({ entity: ref, id: "a", values: { secret } }), mapping as never, "postgres")).toThrow(/unsealed/)
    }
    const [sealed] = await sealSemanticCommands([insertCommand({ entity: ref, values: { id: "a", tenantId: "t1", secret: "x" } })], { entityFor: () => descriptor() as never, encryption, findStored: async () => null })
    expect(planSemanticWrite(sealed as never, mapping as never, "postgres").kind).toBe("insert")
    expect(() => planSemanticWrite(insertCommand({ entity: ref, values: { id: "a", tenantId: "t1", secret: null } }), mapping as never, "postgres")).not.toThrow()
  })
})

describe("idempotency sealing", () => {
  const response = { status: 201, headers: [], body: "{\"secret\":\"marker\"}" } as unknown as SerializedResponse

  it("seals the body under its tenant, scope and key, and keys the fingerprint", async () => {
    const sealing = idempotencySealing(encryption, "t1", "scope", "key")
    const stored = await sealing.seal(response)
    expect(stored.body).toMatch(/^xdoc1\./)
    expect(stored).toMatchObject({ status: 201, headers: [] })
    await expect(sealing.open(stored)).resolves.toEqual(response)
    await expect(sealing.open(response)).resolves.toBe(response)
    for (const other of [idempotencySealing(encryption, "t2", "scope", "key"), idempotencySealing(encryption, "t1", "scope2", "key"), idempotencySealing(encryption, "t1", "scope", "key2")]) await expect(other.open(stored)).rejects.toThrow(PersistenceError)
    const digest = await sealing.fingerprint("abc")
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    expect(digest).not.toBe(await idempotencySealing(encryption, "t2", "scope", "key").fingerprint("abc"))
    await expect(PLAIN_IDEMPOTENCY.open(stored)).rejects.toThrow(/no field encryption/)
    await expect(PLAIN_IDEMPOTENCY.open(response)).resolves.toBe(response)
    await expect(PLAIN_IDEMPOTENCY.seal(response)).resolves.toBe(response)
    await expect(PLAIN_IDEMPOTENCY.fingerprint("abc")).resolves.toBe("abc")
    expect(idempotencySealing(undefined, "t1", "s", "k")).toBe(PLAIN_IDEMPOTENCY)
  })
})

describe("ABAC bundles over encrypted fields", () => {
  const resolve = (condition: ReturnType<typeof Predicate.eq>) => {
    const bundle = { policies: [{ source: { policyId: "p1" }, compiledConditions: condition }] }
    const deps = withDurableAbacGuard(descriptor() as never, { resolveAbacBundle: async () => bundle } as never)
    return (deps.resolveAbacBundle as (input: unknown) => Promise<unknown>)({ moduleKey: "m" })
  }

  it("refuses a condition the database cannot answer, on every route", async () => {
    await expect(resolve(Predicate.eq("secret", "x"))).resolves.toBeDefined()
    await expect(resolve(Predicate.isNull("secret"))).resolves.toBeDefined()
    for (const condition of [Predicate.contains("secret", "x"), Predicate.gt("secret", "x"), Predicate.eq("secretIndex", "x")]) await expect(resolve(condition)).rejects.toThrow(ConfigurationError)
  })
})

describe("includes of an entity with encrypted fields", () => {
  const graph = (options: { parentCache?: boolean; encryptedKey?: boolean }) => {
    const base = { entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, routes: { create: false, update: false, delete: false }, audit: false, validation: { idParams: z.object({ id: z.string() }) } }
    const person = defineEntity({ ...base, moduleKey: "enc.person", cache: false, entity: { ...descriptor(), fields: { ...descriptor().fields, secretIndex: { type: "string", nullable: true } } } } as never)
    return defineEntity({
      ...base, moduleKey: "enc.doc", cache: options.parentCache ? { tag: "d", keyPrefix: "d" } : false,
      entity: { name: "doc", primaryKey: "id", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, ownerId: { type: "string" } } },
      relations: { owner: { kind: "many-to-one", target: () => person, localKey: "ownerId", targetKey: options.encryptedKey ? "secret" : "id" } },
      includes: { list: ["owner"], detail: ["owner"] },
    } as never)
  }
  const build = (options: Parameters<typeof graph>[0]) => () => buildCrudIncludeConfig(graph(options), {}, (target) => ({ target }) as never)

  it("refuses a cached parent and a join on an encrypted field", () => {
    expect(build({})).not.toThrow()
    expect(build({ parentCache: true })).toThrow(/cache would hold them as plaintext/)
    expect(build({ encryptedKey: true })).toThrow(/joins on the encrypted field "secret"/)
  })
})

describe("idempotent writes with field encryption", () => {
  it("stores a sealed response under a keyed fingerprint and replays it opened", async () => {
    const stored: Array<{ result: SerializedResponse; fingerprint: string }> = []
    const port = {
      acquire: async (request: { fingerprint: string }) => stored.length ? { outcome: "replay" as const, result: stored[0]!.result } : { outcome: "business-committed" as const, token: "t", request, resource: { entity: "enc.write", id: "a" } },
      renew: async () => undefined,
      markCommittedInTransaction: async () => undefined,
      complete: async (request: { result: SerializedResponse; fingerprint: string }) => { stored.push(request) },
    }
    const persistence = { capabilities: { fieldEncryption: encryption, interactiveTransactions: false, atomicBatch: false } }
    const handler = createFrameworkWriteHandler({
      adapterDeps: { assertValidCsrf: () => undefined, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: async ({ moduleKey }: { moduleKey: string }) => allowAllAbacBundle(moduleKey), createIdempotencyPort: () => port } as never,
      requestNormalization: canonicalRequestNormalization(undefined, "enc.write"),
      moduleKey: "enc.write", action: "create", skipCapabilityCheck: true,
      scope: { scope: "platform" },
      createPersistence: () => persistence as never,
      runtimeCapabilities: { deferredExecution: false, cache: false },
      definition: { key: "enc.write.create", kind: "mutation", idempotency: { mode: "required" }, atomicity: { kind: "standard", mode: "required" }, authorization: { authorize: async () => ({ allowed: true }) }, execute: async () => ({}) } as never,
      resolveInput: async () => ({}),
      resolveResourceIdentity: () => ({ entity: "enc.write", id: "a" }),
      recoverCommittedResponse: async () => ({ secret: "marker-value" }),
      validation: { body: z.object({ name: z.string() }) },
    } as never)
    const send = () => handler(new Request("https://enc.test/x", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "k1" }, body: '{"name":"Ada"}' }))
    const first = await send()
    expect(first.status, await first.clone().text()).toBeLessThan(300)
    expect(await first.json()).toEqual({ secret: "marker-value" })
    expect(stored[0]!.result.body).toMatch(/^xdoc1\./)
    expect(stored[0]!.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(stored)).not.toContain("marker-value")
    const replay = await send()
    expect(await replay.json()).toEqual({ secret: "marker-value" })
  })
})
