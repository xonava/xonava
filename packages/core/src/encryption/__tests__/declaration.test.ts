import { describe, expect, it } from "vitest"
import { ConfigurationError, ValidationError } from "../../domain/errors"
import { Predicate } from "../../domain/predicate"
import { assertEncryptedCondition, assertEncryptedPredicate, assertRegisteredEncryption, blindIndexFields, encryptedFieldsOf, hasEncryptedFields, predicateNamesProtectedField, storageViewOf, type EncryptionEntity } from "../declaration"
import { docEntity } from "./support"

const entity = docEntity as unknown as EncryptionEntity
const declared = (fields: Record<string, unknown>, extra: Record<string, unknown> = {}): EncryptionEntity => ({
  name: "e", primaryKey: "id", tenantField: "tenantId", versionField: "version", deletedAtField: "deletedAt",
  fields: { id: { type: "uuid" }, tenantId: { type: "string" }, version: { type: "string" }, deletedAt: { type: "string" }, a: { type: "string" }, ai: { type: "string" }, b: { type: "string" }, ...fields },
  ...extra,
} as unknown as EncryptionEntity)
const secret = (encrypted: unknown, type = "string") => ({ type, encrypted })

describe("encryption declaration", () => {
  it("reads the bindings, once per descriptor", () => {
    expect([...encryptedFieldsOf(entity).values()]).toEqual([
      { field: "secret", index: { field: "secretIndex", unique: false }, acceptPlaintext: false, custom: false },
      { field: "note", acceptPlaintext: false, custom: true },
    ])
    expect(encryptedFieldsOf(entity)).toBe(encryptedFieldsOf(entity))
    expect([...blindIndexFields(entity)]).toEqual(["secretIndex"])
    expect(hasEncryptedFields(entity)).toBe(true)
    expect(hasEncryptedFields(declared({}))).toBe(false)
    expect(encryptedFieldsOf(declared({ c: secret({ acceptPlaintext: true, blindIndex: { field: "ai", unique: true } }) })).get("c")).toEqual({ field: "c", index: { field: "ai", unique: true }, acceptPlaintext: true, custom: false })
  })

  it.each([
    ["a setting that is not an object", { c: secret(false) }, /not an object/],
    ["an array setting", { c: secret([]) }, /not an object/],
    ["a null setting", { c: secret(null) }, /not an object/],
    ["an unknown key", { c: secret({ blindindex: {} }) }, /unknown key "blindindex"/],
    ["a number column", { c: secret(true, "number") }, /cannot be encrypted/],
    ["the primary key", { id: secret(true) }, /primary key field/],
    ["the tenant field", { tenantId: secret(true) }, /tenant field/],
    ["the version field", { version: secret(true) }, /version field/],
    ["the soft-delete field", { deletedAt: secret(true) }, /soft-delete field/],
    ["a non-boolean acceptPlaintext", { c: secret({ acceptPlaintext: "yes" }) }, /acceptPlaintext is not a boolean/],
    ["a non-object blind index", { c: secret({ blindIndex: "ai" }) }, /not an object/],
    ["an unknown blind index key", { c: secret({ blindIndex: { field: "ai", uniq: true } }) }, /unknown key "uniq"/],
    ["an absent index field", { c: secret({ blindIndex: { field: "nope" } }) }, /blindIndex.field/],
    ["an inherited index field", { c: secret({ blindIndex: { field: "toString" } }) }, /blindIndex.field/],
    ["a non-string index name", { c: secret({ blindIndex: { field: 1 } }) }, /blindIndex.field/],
    ["an index on a number column", { n: { type: "number" }, c: secret({ blindIndex: { field: "n" } }) }, /blindIndex.field/],
    ["an index on itself", { c: secret({ blindIndex: { field: "c" } }) }, /blindIndex.field/],
    ["an index on a role field", { c: secret({ blindIndex: { field: "tenantId" } }) }, /blindIndex.field/],
    ["a shared index column", { c: secret({ blindIndex: { field: "ai" } }), d: secret({ blindIndex: { field: "ai" } }) }, /blindIndex.field/],
    ["a non-boolean unique", { c: secret({ blindIndex: { field: "ai", unique: 1 } }) }, /unique is not a boolean/],
  ])("refuses %s", (_name, fields, message) => {
    expect(() => encryptedFieldsOf(declared(fields))).toThrow(message)
    expect(() => encryptedFieldsOf(declared(fields))).toThrow(ConfigurationError)
  })

  it("needs a uuid or string primary key, and an active-row filter on plain fields", () => {
    expect(() => encryptedFieldsOf(declared({ id: { type: "number" }, c: secret(true) }))).toThrow(/uuid or string/)
    expect(() => encryptedFieldsOf(declared({ c: secret(true) }, { primaryKey: "absent" }))).toThrow(/uuid or string/)
    for (const filter of [Predicate.eq("c", 1), Predicate.not(Predicate.eq("c", 1)), Predicate.and(Predicate.eq("a", 1), Predicate.or(Predicate.eq("ai", 1)))]) {
      expect(() => encryptedFieldsOf(declared({ c: secret({ blindIndex: { field: "ai" } }) }, { activeRowFilter: filter }))).toThrow(/activeRowFilter/)
    }
    expect(() => encryptedFieldsOf(declared({ c: secret(true) }, { activeRowFilter: Predicate.and(Predicate.eq("a", 1), Predicate.alwaysTrue()) }))).not.toThrow()
  })

  it("answers presence always, equality through a blind index, and nothing else", () => {
    for (const op of ["isNull", "isNotNull"]) for (const field of ["secret", "note", "name"]) expect(() => assertEncryptedCondition(entity, field, op)).not.toThrow()
    for (const op of ["eq", "neq", "in"]) {
      expect(() => assertEncryptedCondition(entity, "secret", op)).not.toThrow()
      expect(() => assertEncryptedCondition(entity, "note", op)).toThrow(/declare a blindIndex/)
    }
    for (const op of ["gt", "gte", "lt", "lte", "contains", "startsWith", "endsWith", "notIn"]) expect(() => assertEncryptedCondition(entity, "secret", op)).toThrow(/only eq, neq and in/)
    expect(() => assertEncryptedCondition(entity, "secretIndex", "isNull")).toThrow(ValidationError)
    expect(() => assertEncryptedCondition(entity, "name", "contains")).not.toThrow()
  })

  it("walks a predicate", () => {
    const bad = Predicate.gt("secret", "a")
    for (const filter of [bad, Predicate.not(bad), Predicate.and(Predicate.eq("name", "a"), bad), Predicate.or(Predicate.eq("name", "a"), bad)]) {
      expect(() => assertEncryptedPredicate(entity, filter)).toThrow(ValidationError)
      expect(predicateNamesProtectedField(entity, filter)).toBe(true)
    }
    for (const filter of [undefined, Predicate.alwaysTrue(), Predicate.eq("name", "a"), Predicate.not(Predicate.or(Predicate.eq("name", "a")))]) {
      expect(() => assertEncryptedPredicate(entity, filter)).not.toThrow()
      if (filter) expect(predicateNamesProtectedField(entity, filter)).toBe(false)
    }
    expect(predicateNamesProtectedField(entity, Predicate.isNull("secretIndex"))).toBe(true)
    expect(() => assertEncryptedPredicate(declared({}), bad)).not.toThrow()
  })

  it("accepts only the registered declaration, or the storage view it made itself", () => {
    const view = storageViewOf(entity)
    expect(view.fields.secret).toEqual({ type: "string", nullable: true })
    expect(view.fields.note).toEqual({ type: "string", nullable: true })
    expect(view.fields.name).toBe(entity.fields.name)
    expect(view).not.toHaveProperty("versionField")
    expect(view).not.toHaveProperty("activeRowFilter")
    expect(hasEncryptedFields(view)).toBe(false)
    expect(() => assertRegisteredEncryption(entity, entity)).not.toThrow()
    expect(() => assertRegisteredEncryption(entity, { ...entity })).not.toThrow()
    expect(() => assertRegisteredEncryption(entity, view)).not.toThrow()
    for (const forged of [{ ...view }, JSON.parse(JSON.stringify(view)) as EncryptionEntity, { ...entity, fields: { ...entity.fields, secret: { type: "string" as const } } }]) {
      expect(() => assertRegisteredEncryption(entity, forged)).toThrow(/other encrypted fields/)
    }
    // A view of another declaration is not a view of this one.
    expect(() => assertRegisteredEncryption(entity, storageViewOf(declared({ c: secret(true) })))).toThrow(ConfigurationError)
  })
})
