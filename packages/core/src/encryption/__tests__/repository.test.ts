import { describe, expect, it } from "vitest"
import { ConfigurationError, ConflictError, NotFoundError, OptimisticConcurrencyError, PersistenceError, ValidationError } from "../../domain/errors"
import { Predicate } from "../../domain/predicate"
import { checkCommand, insertCommand, updateCommand, deleteCommand } from "../../persistence/atomicBatchCommands"
import type { QueryOptions } from "../../query/queryPlan"
import type { EncryptionEntity } from "../declaration"
import { createFieldEncryption } from "../fieldEncryption"
import { pinnedValue, sealFilter, sealSemanticCommands, withFieldEncryption } from "../repository"
import { docEntity, memoryKeys, memoryRepository, type Row } from "./support"

const entity = docEntity as unknown as EncryptionEntity
const migrating: EncryptionEntity = { ...entity, fields: { ...entity.fields, secret: { type: "string", nullable: true, encrypted: { blindIndex: { field: "secretIndex" }, acceptPlaintext: true } } } }
type Wrapped = Record<string, (...args: any[]) => Promise<any>>
const setup = (descriptor = entity, rows: Row[] = [], keys = memoryKeys()) => {
  const storage = memoryRepository(rows)
  const encryption = createFieldEncryption({ keys: keys.source })
  return { ...storage, keys, encryption, wrapped: withFieldEncryption(storage.repository, descriptor, encryption) as unknown as Wrapped }
}
const doc = (id: string, secret: string | null = "s", tenantId = "t1"): Row => ({ id, tenantId, name: "n", secret, note: null, version: 1 })
const tenant = Predicate.eq("tenantId", "t1")
const byId = (id: string) => Predicate.and(Predicate.eq("id", id), tenant)
const ids = async (wrapped: Wrapped, filter: ReturnType<typeof Predicate.eq> | ReturnType<typeof Predicate.and>) => (await wrapped.findMany!({ filter })).rows.map((row: Row) => row.id)

describe("withFieldEncryption", () => {
  it("returns an entity without encrypted fields as it is, and refuses one with them and no encryption", () => {
    const repository = {}
    expect(withFieldEncryption(repository, { name: "p", fields: { id: { type: "string" } } }, undefined)).toBe(repository)
    expect(() => withFieldEncryption(repository, entity, undefined)).toThrow(/without fieldEncryption/)
  })

  it("exposes only the methods it seals or opens", () => {
    const { wrapped } = setup()
    expect(Object.keys(wrapped).sort()).toEqual(["bulkInsert", "countUpTo", "delete", "deleteWhere", "findById", "findByIdForUpdate", "findMany", "findOneWhere", "insert", "update", "updateManyWhere", "updateOneWhere", "updateOneWhereReturning"])
    expect(Object.keys(withFieldEncryption({ findById: async () => null }, entity, setup().encryption))).toEqual(["findById"])
  })

  it("stores sealed values and returns plaintext from every read and write", async () => {
    const { wrapped, rows } = setup()
    const inserted = await wrapped.insert!({ ...doc("a", "one"), note: { deep: [1] } })
    expect(inserted).toMatchObject({ secret: "one", note: { deep: [1] } })
    expect(inserted).not.toHaveProperty("secretIndex")
    expect(rows[0]!.secret).toMatch(/^xenc1\./)
    expect(rows[0]!.note).toMatch(/^xenc1\./)
    expect(rows[0]!.secretIndex).toMatch(/^xbi1\./)
    for (const read of [wrapped.findById!("a"), wrapped.findByIdForUpdate!("a"), wrapped.findOneWhere!(byId("a"))]) expect(await read).toMatchObject({ secret: "one", note: { deep: [1] } })
    await expect(wrapped.findById!("zz")).resolves.toBeNull()
    await expect(wrapped.findOneWhere!(byId("zz"))).resolves.toBeNull()
    const many = await wrapped.bulkInsert!([doc("b", "two"), doc("c", null)])
    expect(many.map((row: Row) => row.secret)).toEqual(["two", null])
    expect(rows[2]).toMatchObject({ secret: null, secretIndex: null })
    expect(await wrapped.countUpTo!(undefined, 10)).toBe(3)
    expect(await wrapped.countUpTo!(Predicate.and(Predicate.eq("secret", "two"), tenant), 10)).toBe(1)
  })

  it("assigns a missing id before binding, and leaves it to the database otherwise", async () => {
    const { wrapped, rows } = setup()
    const { id: _, ...anonymous } = doc("x", "one")
    const inserted = await wrapped.insert!(anonymous)
    expect(inserted.id).toMatch(/^[0-9a-f-]{36}$/)
    await expect(wrapped.findById!(inserted.id)).resolves.toMatchObject({ secret: "one" })
    await wrapped.insert!({ ...anonymous, secret: null })
    expect(rows[1]).not.toHaveProperty("id")
  })

  it("refuses a value of a string field that is not a string, a blind index write and a row it cannot bind", async () => {
    const { wrapped, rows } = setup()
    await expect(wrapped.insert!(doc("a", 7 as unknown as string))).rejects.toThrow(ValidationError)
    await expect(wrapped.insert!({ ...doc("a"), secretIndex: "forged" })).rejects.toThrow(/blind index/)
    await expect(wrapped.insert!({ ...doc("a", null), secretIndex: "forged" })).rejects.toThrow(/blind index/)
    const { tenantId: _, ...untenanted } = doc("a")
    await expect(wrapped.insert!(untenanted)).rejects.toThrow(/no tenantId/)
    expect(rows).toEqual([])
  })

  it("widens a projection that reads an encrypted field and removes the added columns again", async () => {
    const { wrapped, calls } = setup()
    await wrapped.insert!(doc("a", "one"))
    const projected = await wrapped.findMany!({ projection: { fields: ["secret"] } })
    expect(projected.rows).toEqual([{ secret: "one" }])
    expect((calls.at(-1)!.args[0] as QueryOptions).projection!.fields).toEqual(["secret", "id", "tenantId"])
    expect((await wrapped.findMany!({ projection: { fields: ["tenantId", "note"] } })).rows).toEqual([{ tenantId: "t1", note: null }])
    expect((await wrapped.findMany!({ projection: { fields: ["name"] } })).rows).toEqual([{ name: "n" }])
    expect((calls.at(-1)!.args[0] as QueryOptions).projection!.fields).toEqual(["name"])
    await expect(wrapped.findMany!()).resolves.toMatchObject({ rows: [{ secret: "one" }] })
    for (const field of ["secret", "note", "secretIndex"]) await expect(wrapped.findMany!({ sort: [{ field, direction: "asc" }] })).rejects.toThrow(ConfigurationError)
    await expect(wrapped.findMany!({ sort: [{ field: "name", direction: "asc" }] })).resolves.toBeDefined()
  })

  it("refuses a plaintext or foreign value unless the field accepts plaintext", async () => {
    for (const secret of ["plain", "xbi1.a.b", 5]) await expect(setup(entity, [doc("a", secret as string)]).wrapped.findById!("a")).rejects.toThrow(PersistenceError)
    await expect(setup(migrating, [doc("a", "plain")]).wrapped.findById!("a")).resolves.toMatchObject({ secret: "plain" })
    await expect(setup(migrating, [{ ...doc("a"), note: "plain" }]).wrapped.findById!("a")).rejects.toThrow(/not an envelope/)
  })

  it("treats uuid ids and tenant ids without case", async () => {
    const uuid: EncryptionEntity = { ...entity, fields: { ...entity.fields, id: { type: "uuid" }, tenantId: { type: "uuid" } } }
    const { wrapped, rows } = setup(uuid)
    await wrapped.insert!({ ...doc("ABCD"), tenantId: "EF01" })
    Object.assign(rows[0]!, { id: "abcd", tenantId: "ef01" })
    await expect(wrapped.findById!("abcd")).resolves.toMatchObject({ secret: "s" })
    const exact = setup()
    await exact.wrapped.insert!(doc("ABCD"))
    exact.rows[0]!.id = "abcd"
    await expect(exact.wrapped.findById!("abcd")).rejects.toThrow(/does not authenticate/)
  })

  it("answers equality with the same rows a plain column would, NULLs included", async () => {
    const { wrapped, rows } = setup()
    for (const [id, secret] of [["a", "one"], ["b", "two"], ["c", null], ["d", "one"]] as const) await wrapped.insert!(doc(id, secret))
    const plain = memoryRepository(rows.map((row, index) => ({ ...row, secret: ["one", "two", null, "one"][index] })))
    const conditions = (field: string) => [
      Predicate.eq(field, "one"), Predicate.neq(field, "one"), Predicate.in(field, ["two", "one"]), Predicate.in(field, ["two"]), Predicate.in(field, []),
      Predicate.isNull(field), Predicate.isNotNull(field), Predicate.eq(field, null as never), Predicate.in(field, [null as never, "two"]),
      Predicate.not(Predicate.eq(field, "one")), Predicate.or(Predicate.eq(field, "two"), Predicate.eq(field, "one")),
    ]
    const stored = conditions("secret"), reference = conditions("secret")
    for (let index = 0; index < stored.length; index++) {
      const expected = (await plain.repository.findMany({ filter: Predicate.and(tenant, reference[index]!) })).rows.map((row) => row.id)
      expect(await ids(wrapped, Predicate.and(tenant, stored[index]!)), JSON.stringify(reference[index])).toEqual(expected)
    }
  })

  it("needs the tenant of an equality, from the filter or the caller", async () => {
    const { wrapped, encryption } = setup()
    await expect(wrapped.findMany!({ filter: Predicate.eq("secret", "one") })).rejects.toThrow(/needs the tenant/)
    await expect(wrapped.countUpTo!(Predicate.or(tenant, Predicate.eq("secret", "one")), 1)).rejects.toThrow(/needs the tenant/)
    await expect(sealFilter(entity, Predicate.eq("secret", "one"), encryption.session(), "t1")).resolves.toMatchObject({ field: "secretIndex", op: "eq" })
    await expect(sealFilter(entity, Predicate.isNull("secret"), encryption.session())).resolves.toEqual(Predicate.isNull("secret"))
    const { tenantField: _tenant, ...platform } = entity
    await expect(sealFilter(platform, Predicate.eq("secret", "one"), encryption.session())).resolves.toMatchObject({ field: "secretIndex" })
    await expect(wrapped.findMany!({ filter: Predicate.and(tenant, Predicate.contains("secret", "o")) })).rejects.toThrow(ValidationError)
    await expect(wrapped.deleteWhere!(Predicate.and(tenant, Predicate.gt("secret", "o")))).rejects.toThrow(ValidationError)
  })

  it("also matches unmigrated plaintext while the field accepts it", async () => {
    const { wrapped } = setup(migrating, [doc("p", "one"), { ...doc("q", "two"), secretIndex: null }])
    for (const row of [doc("a", "one"), doc("b", "two")]) await wrapped.insert!(row)
    expect(await ids(wrapped, Predicate.and(tenant, Predicate.eq("secret", "one")))).toEqual(["a", "p"])
    expect(await ids(wrapped, Predicate.and(tenant, Predicate.neq("secret", "one")))).toEqual(["b", "q"])
    expect(await ids(wrapped, Predicate.and(tenant, Predicate.in("secret", ["two"])))).toEqual(["b", "q"])
    // An envelope given as the value is never compared with the stored text.
    const envelope = (await setup(migrating).wrapped.insert!(doc("z", "one")), "xenc1.a.b.c")
    const sealed = await sealFilter(migrating, Predicate.and(tenant, Predicate.eq("secret", envelope)), setup().encryption.session())
    expect(JSON.stringify(sealed)).not.toContain('"secret"')
  })

  it("delete passes through, and deleteWhere is sealed", async () => {
    const { wrapped, rows } = setup()
    await wrapped.insert!(doc("a", "one"))
    await wrapped.insert!(doc("b", "two"))
    await wrapped.delete!("a", {})
    await expect(wrapped.deleteWhere!(Predicate.and(tenant, Predicate.eq("secret", "two")), {})).resolves.toEqual({ deletedCount: 1 })
    expect(rows).toEqual([])
  })

  it("binds an update to the stored record", async () => {
    const { wrapped, rows, calls } = setup()
    await wrapped.insert!(doc("a", "one"))
    await expect(wrapped.update!("a", { secret: "two" })).resolves.toMatchObject({ secret: "two" })
    await expect(wrapped.update!("a", { secret: null })).resolves.toMatchObject({ secret: null })
    expect(rows[0]!.secretIndex).toBeNull()
    calls.length = 0
    await wrapped.update!("a", { name: "renamed" })
    expect(calls.map((call) => call.method)).toEqual(["update"])
    expect(calls[0]!.args[1]).toEqual({ name: "renamed" })
    await expect(wrapped.update!("zz", { secret: "x" })).rejects.toThrow(NotFoundError)
    await expect(wrapped.update!("zz", { secret: "x" }, { optimisticConcurrency: { expectedVersion: 1 } })).rejects.toThrow(OptimisticConcurrencyError)
  })

  it("refuses an update that moves a record to another id or tenant", async () => {
    const { wrapped } = setup()
    await wrapped.insert!(doc("a", "one"))
    await expect(wrapped.update!("a", { id: "a", tenantId: "t1", secret: "two" })).resolves.toMatchObject({ secret: "two" })
    for (const data of [{ tenantId: "t2" }, { tenantId: null }, { id: "b" }, { tenantId: "t2", secret: "x" }]) {
      await expect(wrapped.update!("a", data)).rejects.toThrow(/cannot be changed/)
      for (const method of ["updateOneWhere", "updateOneWhereReturning", "updateManyWhere"]) await expect(wrapped[method]!(byId("a"), data)).rejects.toThrow(/cannot be changed/)
    }
    await expect(wrapped.updateOneWhere!(byId("a"), { tenantId: "t1", name: "m" })).resolves.toEqual({ updatedCount: 1 })
    await expect(wrapped.updateOneWhere!(Predicate.eq("id", "a"), { tenantId: "t1" })).rejects.toThrow(/cannot be changed/)
  })

  it.each([
    ["updateOneWhere", { updatedCount: 1 }, { updatedCount: 0 }],
    ["updateManyWhere", 1, 0],
  ])("seals %s for the one record its filter names", async (method, done, missed) => {
    const { wrapped } = setup()
    await wrapped.insert!(doc("a", "one"))
    await expect(wrapped[method]!(byId("a"), { secret: "two" })).resolves.toEqual(done)
    await expect(wrapped.findById!("a")).resolves.toMatchObject({ secret: "two" })
    await expect(wrapped[method]!(Predicate.and(Predicate.eq("id", "a"), tenant, Predicate.eq("secret", "two")), { secret: "three" })).resolves.toEqual(done)
    await expect(wrapped[method]!(Predicate.eq("name", "n"), { secret: "x" })).rejects.toThrow(/one record at a time/)
    await expect(wrapped[method]!(Predicate.eq("name", "n"), { name: "m" })).resolves.toBeDefined()
    // A missing record is a miss, not an error, whether or not the filter names a tenant.
    await expect(wrapped[method]!(byId("zz"), { secret: "x" })).resolves.toEqual(missed)
    await expect(wrapped[method]!(Predicate.eq("id", "zz"), { secret: "x" })).resolves.toEqual(missed)
    await expect(wrapped[method]!(Predicate.eq("id", "zz"), { secret: "x" }, { optimisticConcurrency: { expectedVersion: 1 } })).rejects.toThrow(OptimisticConcurrencyError)
  })

  it("returns the opened row from updateOneWhereReturning, and takes the tenant of an equality from the record", async () => {
    const { wrapped } = setup()
    await wrapped.insert!(doc("a", "one"))
    await expect(wrapped.updateOneWhereReturning!(Predicate.and(Predicate.eq("id", "a"), Predicate.eq("secret", "one")), { secret: "two" })).resolves.toMatchObject({ secret: "two" })
    await expect(wrapped.updateOneWhereReturning!(byId("zz"), { secret: "x" })).resolves.toBeNull()
    await expect(wrapped.updateOneWhereReturning!(Predicate.eq("id", "zz"), { secret: "x" })).resolves.toBeNull()
  })

  it("finds the value a filter pins", () => {
    expect(pinnedValue(Predicate.eq("id", 1), "id")).toBe(1)
    expect(pinnedValue(Predicate.and(Predicate.eq("a", 1), Predicate.and(Predicate.eq("id", 2))), "id")).toBe(2)
    for (const filter of [undefined, Predicate.neq("id", 1), Predicate.or(Predicate.eq("id", 1)), Predicate.not(Predicate.eq("id", 1)), Predicate.eq("id", null as never), Predicate.alwaysTrue()]) expect(pinnedValue(filter, "id")).toBeUndefined()
  })
})

describe("sealSemanticCommands", () => {
  const ref = { name: "doc", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: Object.keys(entity.fields) }
  const plainRef = { name: "plain", primaryKey: "id", fields: ["id", "name"] }
  const plain: EncryptionEntity = { name: "plain", fields: { id: { type: "string" }, name: { type: "string" } } }
  const run = (commands: Parameters<typeof sealSemanticCommands>[0], stored: Row | null = null, encryption = createFieldEncryption({ keys: memoryKeys().source })) => {
    const asked: unknown[] = []
    return sealSemanticCommands(commands, { entityFor: (target) => target.name === "doc" ? entity : target.name === "plain" ? plain : undefined, encryption, findStored: async (_entity, id) => { asked.push(id); return stored } })
      .then((sealed) => ({ sealed: sealed as unknown as Array<Record<string, any>>, asked }))
  }

  it("leaves other commands as they are", async () => {
    const commands = [insertCommand({ entity: plainRef, values: { id: "1", name: "n" } })]
    expect((await run(commands)).sealed[0]).toBe(commands[0])
  })

  it("seals an insert and an update of the record it inserted without reading the database", async () => {
    const { sealed, asked } = await run([
      insertCommand({ entity: ref, values: { id: "a", tenantId: "t1", secret: "one" } }),
      updateCommand({ entity: ref, id: "a", values: { secret: "two" }, expectedVersion: 1, condition: Predicate.eq("secret", "one") }),
    ])
    expect(asked).toEqual([])
    for (const command of sealed) expect(command.values.secret).toMatch(/^xenc1\./)
    expect(sealed[1]!.condition).toMatchObject({ field: "secretIndex", value: sealed[0]!.values.secretIndex })
  })

  it("binds an update or delete to the stored record's tenant", async () => {
    const stored = { id: "a", tenantId: "t1" }
    const { sealed, asked } = await run([
      updateCommand({ entity: ref, id: "a", values: { secret: "two" }, expectedVersion: 1 }),
      deleteCommand({ entity: ref, id: "a", expectedVersion: 2, condition: Predicate.eq("secret", "two") }),
    ], stored)
    expect(asked).toEqual(["a", "a"])
    expect(sealed[0]!.values.secret).toMatch(/^xenc1\./)
    expect(sealed[0]).not.toHaveProperty("condition")
    expect(sealed[1]!.condition).toMatchObject({ field: "secretIndex" })
    const pinned = await run([deleteCommand({ entity: ref, id: "a", expectedVersion: 2, condition: byId("a") })])
    expect(pinned.asked).toEqual([])
    const named = await run([updateCommand({ entity: ref, id: "a", values: { name: "m" }, expectedVersion: 1 })])
    expect(named.asked).toEqual([])
    expect(named.sealed[0]!.values).toEqual({ name: "m" })
  })

  it("seals the condition of a check, so it compares the stored form", async () => {
    const { sealed } = await run([checkCommand({ entity: ref, id: "a", condition: Predicate.and(Predicate.eq("secret", "two"), Predicate.eq("tenantId", "t1")) })])
    expect(JSON.stringify(sealed[0])).toContain("secretIndex")
    expect(JSON.stringify(sealed[0])).not.toContain('"two"')
  })

  it("refuses a missing record, a missing id, a moved record and a missing encryption", async () => {
    await expect(run([updateCommand({ entity: ref, id: "a", values: { secret: "x" }, expectedVersion: 1 })])).rejects.toThrow(ConflictError)
    await expect(run([insertCommand({ entity: ref, values: { tenantId: "t1", secret: "x" } })])).rejects.toThrow(/assign the id/)
    await expect(run([insertCommand({ entity: ref, values: { tenantId: "t1", name: "n" } })])).resolves.toBeDefined()
    await expect(run([updateCommand({ entity: ref, id: "a", values: { tenantId: "t2" }, expectedVersion: 1 })])).rejects.toThrow(/cannot be changed/)
    await expect(run([updateCommand({ entity: ref, id: "a", values: { tenantId: "t1" }, expectedVersion: 1, condition: byId("a") })])).resolves.toBeDefined()
    await expect(sealSemanticCommands([insertCommand({ entity: ref, values: { id: "a" } })], { entityFor: () => entity, encryption: undefined, findStored: async () => null })).rejects.toThrow(/without fieldEncryption/)
  })
})
