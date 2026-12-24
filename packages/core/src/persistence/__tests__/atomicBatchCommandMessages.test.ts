import { describe, expect, it } from "vitest"
import { Predicate, type PredicateOp } from "../../domain/predicate"
import { ValidationError } from "../../domain/errors"
import {
  ATOMIC_BATCH_COMMAND_KINDS, auditCommand, cacheGenerationCommand, deleteCommand, idempotencyCommitCommand, insertCommand, normalizeAtomicBatchCommand,
  normalizeAtomicBatchCondition, normalizeAtomicBatchEntity, outboxCommand, updateCommand,
} from "../atomicBatchCommands"

const entity = { name: "tasks", primaryKey: "id", versionField: "version", fields: ["id", "title", "version"] }
const P = "Invalid atomic-batch command: "

/** Each refusal names its cause: the message is part of the contract operators read. */
const refusals: [string, () => unknown, string][] = [
  ["entity not an object", () => insertCommand({ entity: 1 as never, values: { id: "1" } }), "entity must be an object"],
  ["entity an array", () => insertCommand({ entity: [] as never, values: { id: "1" } }), "entity must be an object"],
  ["entity not plain", () => insertCommand({ entity: new Map() as never, values: { id: "1" } }), "entity must be a plain object"],
  ["entity name", () => insertCommand({ entity: { fields: ["id"] } as never, values: { id: "1" } }), "entity.name must be a non-empty string"],
  ["entity namespace", () => insertCommand({ entity: { name: "t", namespace: "", fields: ["id"] }, values: { id: "1" } }), "entity.namespace must be a non-empty string"],
  ["entity primaryKey", () => insertCommand({ entity: { name: "t", primaryKey: "", fields: ["id"] }, values: { id: "1" } }), "entity.primaryKey must be a non-empty string"],
  ["entity versionField", () => insertCommand({ entity: { name: "t", versionField: "", fields: ["id"] }, values: { id: "1" } }), "entity.versionField must be a non-empty string"],
  ["entity fields entry", () => insertCommand({ entity: { name: "t", fields: [""] }, values: { id: "1" } }), "entity.fields entry must be a non-empty string"],
  ["entity fields missing", () => insertCommand({ entity: { name: "t" } as never, values: { id: "1" } }), "entity.fields must be an array of field names or a field descriptor map"],
  ["entity fields string", () => insertCommand({ entity: { name: "t", fields: "id" } as never, values: { id: "1" } }), "entity.fields must be an array of field names or a field descriptor map"],
  ["entity fields null", () => insertCommand({ entity: { name: "t", fields: null } as never, values: { id: "1" } }), "entity.fields must be an array of field names or a field descriptor map"],
  ["entity fields empty", () => insertCommand({ entity: { name: "t", fields: [] }, values: { id: "1" } }), "entity.fields must not be empty"],
  ["entity fields empty map", () => insertCommand({ entity: { name: "t", fields: {} }, values: { id: "1" } }), "entity.fields must not be empty"],
  ["entity fields repeat", () => insertCommand({ entity: { name: "t", fields: ["id", "id"] }, values: { id: "1" } }), "entity.fields must not repeat a field"],
  ["entity primaryKey missing", () => insertCommand({ entity: { name: "t", primaryKey: "pk", fields: ["id"] }, values: { id: "1" } }), "entity.primaryKey must be one of entity.fields"],
  ["entity versionField missing", () => insertCommand({ entity: { name: "t", versionField: "v", fields: ["id"] }, values: { id: "1" } }), "entity.versionField must be one of entity.fields"],
  ["values empty", () => insertCommand({ entity, values: {} }), "insert values must set at least one field"],
  ["update values empty", () => updateCommand({ entity, id: "1", values: {} }), "update values must set at least one field"],
  ["values not object", () => insertCommand({ entity, values: [] as never }), "insert values must be an object"],
  ["values symbol key", () => insertCommand({ entity, values: { [Symbol("s")]: 1 } as never }), "insert values has a symbol key"],
  ["values unknown field", () => insertCommand({ entity, values: { nope: 1 } }), 'insert values sets unknown field "nope" of entity tasks'],
  ["values undefined", () => insertCommand({ entity, values: { title: undefined } }), 'insert values field "title" must not be undefined'],
  ["update sets id", () => updateCommand({ entity, id: "1", values: { id: "2" } }), "update values must not set id"],
  ["update sets version", () => updateCommand({ entity, id: "1", values: { version: 2 } }), "update values must not set version"],
  ["value NaN", () => insertCommand({ entity, values: { title: Number.NaN as never } }), "insert values.title must not be NaN"],
  ["value invalid date", () => insertCommand({ entity, values: { title: new Date("x") as never } }), "insert values.title is an invalid Date"],
  ["value function", () => insertCommand({ entity, values: { title: (() => 1) as never } }), "insert values.title contains an unsupported value"],
  ["value symbol", () => insertCommand({ entity, values: { title: Symbol("x") as never } }), "insert values.title contains an unsupported value"],
  ["value class instance", () => insertCommand({ entity, values: { title: new (class X {})() as never } }), "insert values.title must be a plain object"],
  ["nested value NaN", () => insertCommand({ entity, values: { title: { a: [Number.NaN] } as never } }), "insert values.title must not be NaN"],
  ["id empty", () => deleteCommand({ entity, id: "" }), "id must be a non-empty string or a finite number"],
  ["id NaN", () => deleteCommand({ entity, id: Number.NaN }), "id must be a non-empty string or a finite number"],
  ["id object", () => deleteCommand({ entity, id: {} as never }), "id must be a non-empty string or a finite number"],
  ["version negative", () => deleteCommand({ entity, id: "1", expectedVersion: -1 }), "expectedVersion must be a non-negative safe integer"],
  ["update version fraction", () => updateCommand({ entity, id: "1", values: { title: "x" }, expectedVersion: 0.5 }), "expectedVersion must be a non-negative safe integer"],
  ["delete no version field", () => deleteCommand({ entity: { name: "t", fields: ["id"] }, id: "1", expectedVersion: 1 }), "entity t declares no versionField for expectedVersion"],
  ["update no version field", () => updateCommand({ entity: { name: "t", fields: ["id", "a"] }, id: "1", values: { a: 1 }, expectedVersion: 1 }), "entity t declares no versionField for expectedVersion"],
  ["condition not object", () => deleteCommand({ entity, id: "1", condition: 1 as never }), "condition must be an object"],
  ["condition unknown kind", () => deleteCommand({ entity, id: "1", condition: { kind: "x" } as never }), "condition has an unknown node kind"],
  ["condition unknown op", () => deleteCommand({ entity, id: "1", condition: { kind: "condition", field: "a", op: "like" } as never }), "condition.op is not a known operator"],
  ["condition non-string op", () => deleteCommand({ entity, id: "1", condition: { kind: "condition", field: "a", op: 5 } as never }), "condition.op is not a known operator"],
  ["condition empty field", () => deleteCommand({ entity, id: "1", condition: { kind: "condition", field: "", op: "eq" } as never }), "condition.field must be a non-empty string"],
  ["condition extra key", () => deleteCommand({ entity, id: "1", condition: { kind: "condition", field: "a", op: "eq", sql: "x" } as never }), 'condition has unknown key "sql"'],
  ["condition symbol key", () => deleteCommand({ entity, id: "1", condition: { kind: "literal", value: true, [Symbol("s")]: 1 } as never }), "condition literal has unknown key (symbol)"],
  ["condition NaN", () => deleteCommand({ entity, id: "1", condition: Predicate.eq("a", Number.NaN) }), "condition value must not be NaN"],
  ["condition invalid date", () => deleteCommand({ entity, id: "1", condition: Predicate.eq("a", new Date("x")) }), "condition has an invalid Date"],
  ["condition object value", () => deleteCommand({ entity, id: "1", condition: { kind: "condition", field: "a", op: "eq", value: () => 1 } as never }), "condition value must be a primitive"],
  ["condition range key", () => deleteCommand({ entity, id: "1", condition: { kind: "condition", field: "a", op: "between", value: { lo: 1 } } as never }), 'condition range has unknown key "lo"'],
  ["condition range not plain", () => deleteCommand({ entity, id: "1", condition: { kind: "condition", field: "a", op: "between", value: new Map() } as never }), "condition range must be a plain object"],
  ["condition group not array", () => deleteCommand({ entity, id: "1", condition: { kind: "or", filters: 1 } as never }), "condition group filters must be an array"],
  ["condition group key", () => deleteCommand({ entity, id: "1", condition: { kind: "and", filters: [], x: 1 } as never }), 'condition group has unknown key "x"'],
  ["condition not key", () => deleteCommand({ entity, id: "1", condition: { kind: "not", filter: { kind: "literal", value: true }, x: 1 } as never }), 'condition negation has unknown key "x"'],
  ["condition not missing filter", () => deleteCommand({ entity, id: "1", condition: { kind: "not" } as never }), "condition must be an object"],
  ["condition literal non-boolean", () => deleteCommand({ entity, id: "1", condition: { kind: "literal", value: "yes" } as never }), "condition literal value must be boolean"],
  ["condition literal key", () => deleteCommand({ entity, id: "1", condition: { kind: "literal", value: true, x: 1 } as never }), 'condition literal has unknown key "x"'],
  ["command not object", () => normalizeAtomicBatchCommand(null), "command must be an object"],
  ["command not plain", () => normalizeAtomicBatchCommand(new Map()), "command must be a plain object"],
  ["command version", () => normalizeAtomicBatchCommand({ version: 2, kind: "cacheGeneration", tag: "t" }), "unsupported command version 2"],
  ["command no version", () => normalizeAtomicBatchCommand({ kind: "cacheGeneration", tag: "t" }), "unsupported command version undefined"],
  ["command unknown kind", () => normalizeAtomicBatchCommand({ version: 1, kind: "truncate" }), 'unknown command kind "truncate"'],
  ["command non-string kind", () => normalizeAtomicBatchCommand({ version: 1, kind: 7 }), "unknown command kind 7"],
  ["command missing kind", () => normalizeAtomicBatchCommand({ version: 1 }), "unknown command kind undefined"],
  ["insert extra key", () => normalizeAtomicBatchCommand({ version: 1, kind: "insert", entity, values: { id: "1" }, x: 1 }), 'insert command has unknown key "x"'],
  ["update extra key", () => normalizeAtomicBatchCommand({ version: 1, kind: "update", entity, id: "1", values: { title: "x" }, x: 1 }), 'update command has unknown key "x"'],
  ["delete extra key", () => normalizeAtomicBatchCommand({ version: 1, kind: "delete", entity, id: "1", x: 1 }), 'delete command has unknown key "x"'],
  ["audit extra key", () => normalizeAtomicBatchCommand({ version: 1, kind: "audit", record: {}, x: 1 }), 'audit command has unknown key "x"'],
  ["outbox extra key", () => normalizeAtomicBatchCommand({ version: 1, kind: "outbox", record: {}, x: 1 }), 'outbox command has unknown key "x"'],
  ["idempotency extra key", () => normalizeAtomicBatchCommand({ version: 1, kind: "idempotencyCommit", commit: {}, x: 1 }), 'idempotencyCommit command has unknown key "x"'],
  ["cache extra key", () => normalizeAtomicBatchCommand({ version: 1, kind: "cacheGeneration", tag: "t", x: 1 }), 'cacheGeneration command has unknown key "x"'],
  ["audit not object", () => auditCommand(1 as never), "audit record must be an object"],
  ["audit array", () => auditCommand([] as never), "audit record must be an object"],
  ["audit missing field", () => auditCommand({ id: "a", action: "x", resourceType: "t", resourceId: "1" } as never), "audit record.actor is required"],
  ["outbox not object", () => outboxCommand(null as never), "outbox record must be an object"],
  ["outbox missing field", () => outboxCommand({ id: "o", type: "t", aggregateType: "a", aggregateId: "1" } as never), "outbox record.idempotencyKey is required"],
  ["idempotency not object", () => idempotencyCommitCommand(1 as never), "idempotency commit must be an object"],
  ["idempotency extra key", () => idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f", token: "t", x: 1 } as never), 'idempotency commit has unknown key "x"'],
  ["idempotency scope", () => idempotencyCommitCommand({ key: "k", fingerprint: "f", token: "t" } as never), "idempotency commit scope must be a non-empty string"],
  ["idempotency key", () => idempotencyCommitCommand({ scope: "s", fingerprint: "f", token: "t" } as never), "idempotency commit key must be a non-empty string"],
  ["idempotency fingerprint", () => idempotencyCommitCommand({ scope: "s", key: "k", token: "t" } as never), "idempotency commit fingerprint must be a non-empty string"],
  ["idempotency token", () => idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f" } as never), "idempotency commit token must be a non-empty string"],
  ["idempotency invalidations non-array", () => idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f", token: "t", invalidations: "x" } as never), "idempotency commit invalidations must be non-empty strings"],
  ["idempotency invalidations empty tag", () => idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f", token: "t", invalidations: ["a", ""] } as never), "idempotency commit invalidations must be non-empty strings"],
  ["idempotency invalidations non-string", () => idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f", token: "t", invalidations: [1] } as never), "idempotency commit invalidations must be non-empty strings"],
  ["idempotency resource unsupported", () => idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f", token: "t", resource: (() => 1) as never }), "idempotency commit resource contains an unsupported value"],
  ["cache tag", () => cacheGenerationCommand(""), "cache generation tag must be a non-empty string"],
]

describe("semantic command refusals name their cause", () => {
  it.each(refusals)("%s", (_label, thunk, message) => {
    let error: unknown
    try { thunk() } catch (caught) { error = caught }
    expect(error).toBeInstanceOf(ValidationError)
    expect((error as Error).message).toBe(P + message)
  })
})

describe("semantic command boundaries", () => {
  const nest = (levels: number, leaf: unknown): unknown => { let node = leaf; for (let i = 0; i < levels; i++) node = { x: node }; return node }

  it("accepts values nested to the depth limit and refuses one level more", () => {
    expect(() => insertCommand({ entity, values: { title: nest(33, 1) as never } })).not.toThrow()
    expect(() => insertCommand({ entity, values: { title: nest(34, 1) as never } })).toThrow(`${P}insert values.title is nested too deeply`)
  })

  it("accepts conditions nested to the depth limit and refuses one level more", () => {
    let ok: unknown = Predicate.literal(true)
    for (let i = 0; i < 32; i++) ok = Predicate.not(ok as never)
    expect(() => normalizeAtomicBatchCondition(ok)).not.toThrow()
    expect(() => normalizeAtomicBatchCondition(Predicate.not(ok as never))).toThrow(`${P}condition is nested too deeply`)
  })

  it("accepts every predicate operator and refuses anything else", () => {
    const ops: PredicateOp[] = ["eq", "neq", "contains", "startsWith", "endsWith", "isEmpty", "isNotEmpty", "gt", "lt", "gte", "lte", "isTrue", "isFalse", "isNull", "isNotNull", "in", "includesAny", "includesAll", "between"]
    for (const op of ops) expect(normalizeAtomicBatchCondition({ kind: "condition", field: "a", op })).toEqual({ kind: "condition", field: "a", op })
    for (const op of ["", "EQ", "like", "matches", "regex", "ne", "toString", "constructor", "__proto__"]) expect(() => normalizeAtomicBatchCondition({ kind: "condition", field: "a", op })).toThrow(`${P}condition.op is not a known operator`)
  })

  it("lists exactly the closed kinds", () => {
    expect(ATOMIC_BATCH_COMMAND_KINDS).toEqual(["insert", "update", "delete", "check", "audit", "outbox", "idempotencyCommit", "cacheGeneration"])
    expect(ATOMIC_BATCH_COMMAND_KINDS).toHaveLength(8)
    for (const kind of ATOMIC_BATCH_COMMAND_KINDS) expect(() => normalizeAtomicBatchCommand({ version: 1, kind })).not.toThrow(/unknown command kind/)
  })

  it("leaves optional keys out entirely instead of setting them to undefined", () => {
    const ref = normalizeAtomicBatchEntity({ name: "t", fields: ["id"] })
    expect(Object.keys(ref)).toEqual(["name", "primaryKey", "fields"])
    const withAll = normalizeAtomicBatchEntity({ name: "t", namespace: "n", versionField: "v", fields: ["id", "v"] })
    expect(Object.keys(withAll)).toEqual(["name", "namespace", "primaryKey", "versionField", "fields"])
    const del = deleteCommand({ entity: ref, id: "1" })
    expect(Object.keys(del)).toEqual(["version", "kind", "entity", "id"])
    const commit = idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f", token: "t" })
    expect(Object.keys(commit.commit)).toEqual(["scope", "key", "fingerprint", "token"])
    const full = idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f", token: "t", resource: { kind: "r" } as never, invalidations: ["a"] })
    expect(Object.keys(full.commit)).toEqual(["scope", "key", "fingerprint", "token", "resource", "invalidations"])
    const range = normalizeAtomicBatchCondition({ kind: "condition", field: "a", op: "between", value: { from: 1 } })
    expect(range).toStrictEqual({ kind: "condition", field: "a", op: "between", value: { from: 1 } })
    expect(Object.keys((range as { value: object }).value)).toEqual(["from"])
  })

  it("describes a symbol-keyed command", () => {
    expect(() => normalizeAtomicBatchCommand({ version: 1, kind: "cacheGeneration", tag: "t", [Symbol("s")]: 1 })).toThrow(`${P}cacheGeneration command has unknown key (symbol)`)
  })

  it("accepts a field descriptor map and an array equally", () => {
    expect(normalizeAtomicBatchEntity({ name: "t", fields: { id: {}, a: {} } }).fields).toEqual(["id", "a"])
    expect(normalizeAtomicBatchEntity({ name: "t", fields: ["id", "a"] }).fields).toEqual(["id", "a"])
  })
})
