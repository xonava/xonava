import { describe, expect, it } from "vitest"
import { Predicate } from "../../domain/predicate"
import { ValidationError } from "../../domain/errors"
import {
  ATOMIC_BATCH_COMMAND_KINDS, ATOMIC_BATCH_COMMAND_VERSION, auditCommand, cacheGenerationCommand, deleteCommand, idempotencyCommitCommand, insertCommand,
  isAtomicBatchWriteCommand, normalizeAtomicBatchCommand, normalizeAtomicBatchCondition, normalizeAtomicBatchEntity, outboxCommand, supportsSemanticAtomicBatch,
  updateCommand, withAtomicBatchCondition, checkCommand, isAtomicBatchRowCommand,
} from "../atomicBatchCommands"

const entity = { name: "tasks", primaryKey: "id", versionField: "version", fields: { id: {}, title: {}, status: {}, version: {} } }
const bad = (fn: () => unknown, pattern: RegExp = /Invalid atomic-batch command/) => expect(fn).toThrow(pattern)

describe("semantic command constructors", () => {
  it("builds frozen, versioned, detached commands", () => {
    const values = { id: "1", title: "a", when: undefined }
    delete (values as Record<string, unknown>).when
    const command = insertCommand({ entity, values })
    expect(command).toMatchObject({ version: ATOMIC_BATCH_COMMAND_VERSION, kind: "insert", entity: { name: "tasks", primaryKey: "id", versionField: "version", fields: ["id", "title", "status", "version"] }, values: { id: "1", title: "a" } })
    expect(Object.isFrozen(command)).toBe(true)
    expect(Object.isFrozen(command.values)).toBe(true)
    expect(Object.isFrozen(command.entity)).toBe(true)
    expect(Object.isFrozen(command.entity.fields)).toBe(true)
    values.title = "changed"
    expect(command.values.title).toBe("a")
  })

  it("refuses to mutate a frozen command, in strict mode", () => {
    const command = updateCommand({ entity, id: "1", values: { title: "x" }, condition: Predicate.and(Predicate.eq("status", "open"), Predicate.in("title", ["a"])) })
    const writable = command as unknown as Record<string, unknown>
    expect(() => { writable.kind = "delete" }).toThrow(TypeError)
    expect(() => { (command.values as Record<string, unknown>).title = "y" }).toThrow(TypeError)
    expect(() => { (command.entity as unknown as Record<string, unknown>).name = "other" }).toThrow(TypeError)
    expect(() => { (command.entity.fields as string[]).push("x") }).toThrow(TypeError)
    expect(() => { (command.condition as unknown as { filters: unknown[] }).filters.push(1) }).toThrow(TypeError)
    expect(() => { delete writable.values }).toThrow(TypeError)
  })

  it("applies defaults: primary key id, optional namespace", () => {
    const command = deleteCommand({ entity: { name: "t", namespace: "ns", fields: ["id"] }, id: 7 })
    expect(command.entity).toEqual({ name: "t", namespace: "ns", primaryKey: "id", fields: ["id"] })
    expect(command.id).toBe(7)
    expect("expectedVersion" in command).toBe(false)
    expect("condition" in command).toBe(false)
  })

  it("keeps expectedVersion and condition on update and delete", () => {
    const condition = Predicate.eq("status", "open")
    const update = updateCommand({ entity, id: "1", values: { title: "x" }, expectedVersion: 3, condition })
    const del = deleteCommand({ entity, id: "1", expectedVersion: 0, condition })
    expect(update).toMatchObject({ expectedVersion: 3, condition })
    expect(del).toMatchObject({ expectedVersion: 0, condition })
    expect(update.condition).not.toBe(condition)
  })

  describe("entity validation", () => {
    it.each([
      ["null", null], ["a string", "tasks"], ["an array", []], ["no name", { fields: ["id"] }], ["an empty name", { name: "", fields: ["id"] }],
      ["a numeric name", { name: 1, fields: ["id"] }], ["an empty namespace", { name: "t", namespace: "", fields: ["id"] }],
      ["no fields", { name: "t" }], ["empty fields", { name: "t", fields: [] }], ["duplicate fields", { name: "t", fields: ["id", "id"] }],
      ["a primary key outside the fields", { name: "t", primaryKey: "pk", fields: ["id"] }], ["an empty primary key", { name: "t", primaryKey: "", fields: ["id"] }],
      ["a version field outside the fields", { name: "t", versionField: "v", fields: ["id"] }], ["empty field names", { name: "t", fields: [""] }],
      ["a non-plain fields map", { name: "t", fields: new Map() }], ["an empty version field", { name: "t", versionField: "", fields: ["id"] }],
    ])("refuses %s", (_label, value) => {
      bad(() => insertCommand({ entity: value as never, values: { id: "1" } }))
    })

    it("accepts a normalized reference again", () => {
      const ref = normalizeAtomicBatchEntity(entity)
      expect(normalizeAtomicBatchEntity(ref)).toEqual(ref)
    })
  })

  describe("values validation", () => {
    it.each([
      ["empty", {}], ["unknown field", { nope: 1 }], ["undefined value", { title: undefined }], ["a function", { title: () => 1 }], ["a symbol value", { title: Symbol("x") }],
      ["NaN", { title: Number.NaN }], ["an invalid date", { title: new Date("x") }], ["a class instance", { title: new (class Foo {})() }], ["a Map", { title: new Map() }],
      ["an array", [1] as never], ["null", null as never], ["a primitive", "x" as never],
    ])("refuses %s on insert and update", (_label, values) => {
      bad(() => insertCommand({ entity, values: values as never }))
      bad(() => updateCommand({ entity, id: "1", values: values as never }))
    })

    it("refuses a symbol key", () => {
      bad(() => insertCommand({ entity, values: { [Symbol("s")]: 1 } as never }))
    })

    it("refuses an accessor property", () => {
      const values = {}
      Object.defineProperty(values, "title", { enumerable: true, get: () => "x" })
      bad(() => insertCommand({ entity, values }), /data property/)
    })

    it("refuses a non-plain values object but accepts a null-prototype one", () => {
      bad(() => insertCommand({ entity, values: new (class V { title = "x" })() as never }), /plain object/)
      expect(insertCommand({ entity, values: Object.assign(Object.create(null) as object, { title: "x" }) }).values).toEqual({ title: "x" })
    })

    it("refuses to set the primary key or the version column on update", () => {
      bad(() => updateCommand({ entity, id: "1", values: { id: "2" } }), /must not set id/)
      bad(() => updateCommand({ entity, id: "1", values: { version: 9 } }), /must not set version/)
      expect(insertCommand({ entity, values: { id: "1", version: 1 } }).values).toEqual({ id: "1", version: 1 })
    })

    it("snapshots nested values, dates and bytes and refuses deep nesting", () => {
      const date = new Date("2026-01-01T00:00:00.000Z")
      const bytes = new Uint8Array([1, 2])
      const nested = { a: [1, { b: 2 }] }
      const command = insertCommand({ entity, values: { id: "1", title: nested as never, status: date as never, version: bytes as never } })
      date.setUTCFullYear(2000); bytes[0] = 9; nested.a.push(3)
      expect(command.values.status).toEqual(new Date("2026-01-01T00:00:00.000Z"))
      expect([...(command.values.version as Uint8Array)]).toEqual([1, 2])
      expect(command.values.title).toEqual({ a: [1, { b: 2 }] })
      expect(Object.isFrozen(command.values.title)).toBe(true)
      let deep: unknown = 1
      for (let i = 0; i < 40; i++) deep = { x: deep }
      bad(() => insertCommand({ entity, values: { id: "1", title: deep as never } }), /nested too deeply/)
    })

    it("accepts null, bigint, boolean and number values", () => {
      expect(insertCommand({ entity, values: { id: "1", title: null as never, status: 12n as never, version: 1 } }).values).toMatchObject({ title: null, status: 12n })
    })
  })

  describe("id and version validation", () => {
    it.each(["", null, undefined, Number.NaN, Number.POSITIVE_INFINITY, {}, true])("refuses id %s", (id) => {
      bad(() => updateCommand({ entity, id: id as never, values: { title: "x" } }))
      bad(() => deleteCommand({ entity, id: id as never }))
    })

    it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1", Number.NaN, null])("refuses expectedVersion %s", (version) => {
      bad(() => updateCommand({ entity, id: "1", values: { title: "x" }, expectedVersion: version as never }))
      bad(() => deleteCommand({ entity, id: "1", expectedVersion: version as never }))
    })

    it("refuses expectedVersion on an entity with no version field", () => {
      const plain = { name: "t", fields: ["id", "title"] }
      bad(() => updateCommand({ entity: plain, id: "1", values: { title: "x" }, expectedVersion: 1 }), /versionField/)
      bad(() => deleteCommand({ entity: plain, id: "1", expectedVersion: 1 }), /versionField/)
    })
  })

  describe("condition validation", () => {
    it("accepts every predicate shape and detaches it", () => {
      const date = new Date("2026-01-01T00:00:00.000Z")
      const condition = Predicate.and(
        Predicate.or(Predicate.eq("status", "a"), Predicate.in("title", ["x", "y"]), Predicate.between("version", { from: 1, to: 3 }), Predicate.between("version", { from: 1 }), Predicate.eq("title", date)),
        Predicate.not(Predicate.isNull("title")), Predicate.literal(true), Predicate.isTrue("status"),
      )
      const copy = normalizeAtomicBatchCondition(condition)
      expect(copy).toEqual(condition)
      expect(copy).not.toBe(condition)
    })

    it.each([
      ["a non-object", 1], ["an unknown kind", { kind: "regex", field: "a" }], ["an unknown op", { kind: "condition", field: "a", op: "sql" }], ["a non-string op", { kind: "condition", field: "a", op: 1 }],
      ["an empty field", { kind: "condition", field: "", op: "eq", value: 1 }], ["an object value", { kind: "condition", field: "a", op: "eq", value: { x: 1 } }],
      ["an extra key", { kind: "condition", field: "a", op: "eq", value: 1, raw: "1=1" }], ["a non-array group", { kind: "and", filters: {} }],
      ["a group extra key", { kind: "and", filters: [], extra: 1 }], ["a non-boolean literal", { kind: "literal", value: 1 }], ["a not with no filter", { kind: "not" }],
      ["a non-primitive in a list", { kind: "condition", field: "a", op: "in", value: [{}] }], ["an invalid range key", { kind: "condition", field: "a", op: "between", value: { lo: 1 } }],
      ["NaN", { kind: "condition", field: "a", op: "eq", value: Number.NaN }], ["an invalid Date", { kind: "condition", field: "a", op: "eq", value: new Date("x") }],
      ["a literal extra key", { kind: "literal", value: true, extra: 1 }], ["a not extra key", { kind: "not", filter: { kind: "literal", value: true }, extra: 1 }],
    ])("refuses %s", (_label, condition) => {
      bad(() => deleteCommand({ entity, id: "1", condition: condition as never }))
    })

    it("refuses a predicate nested deeper than the limit", () => {
      let node: unknown = Predicate.literal(true)
      for (let i = 0; i < 40; i++) node = Predicate.not(node as never)
      bad(() => deleteCommand({ entity, id: "1", condition: node as never }), /nested too deeply/)
    })

    it("refuses a predicate with an accessor", () => {
      const node = { kind: "literal" }
      Object.defineProperty(node, "value", { enumerable: true, get: () => true })
      bad(() => deleteCommand({ entity, id: "1", condition: node as never }), /data property/)
    })
  })

  describe("side-effect commands", () => {
    const actor = { id: "u", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-01-01T00:00:00.000Z" } } as never
    const record = { id: "a1", occurredAt: new Date(), action: "x", resourceType: "t", resourceId: "1", actor, tenantId: null, oldValue: null, newValue: null }

    it("wraps an audit record, an outbox record, an idempotency commit and a cache tag", () => {
      expect(auditCommand(record)).toMatchObject({ kind: "audit", version: 1, record: { id: "a1" } })
      expect(Object.isFrozen(auditCommand(record).record)).toBe(true)
      const outbox = { id: "o1", type: "t", aggregateType: "a", aggregateId: "1", idempotencyKey: "k" } as never
      expect(outboxCommand(outbox)).toMatchObject({ kind: "outbox", record: { id: "o1" } })
      const commit = idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f", token: "t", invalidations: ["tag"], resource: { type: "r", id: "1" } as never })
      expect(commit.commit).toEqual({ scope: "s", key: "k", fingerprint: "f", token: "t", invalidations: ["tag"], resource: { type: "r", id: "1" } })
      expect(Object.isFrozen(commit.commit)).toBe(true)
      expect(cacheGenerationCommand("tag")).toEqual({ version: 1, kind: "cacheGeneration", tag: "tag" })
    })

    it.each([
      ["audit without an id", () => auditCommand({ ...record, id: undefined } as never)],
      ["audit with a non-object", () => auditCommand(null as never)],
      ["audit with an array", () => auditCommand([] as never)],
      ["outbox without a type", () => outboxCommand({ id: "o", aggregateType: "a", aggregateId: "1", idempotencyKey: "k" } as never)],
      ["idempotency without a token", () => idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f" } as never)],
      ["idempotency with an extra key", () => idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f", token: "t", extra: 1 } as never)],
      ["idempotency with bad invalidations", () => idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f", token: "t", invalidations: [""] } as never)],
      ["idempotency with non-array invalidations", () => idempotencyCommitCommand({ scope: "s", key: "k", fingerprint: "f", token: "t", invalidations: "x" } as never)],
      ["an empty cache tag", () => cacheGenerationCommand("")],
      ["a numeric cache tag", () => cacheGenerationCommand(1 as never)],
    ])("refuses %s", (_label, make) => bad(make))
  })
})

describe("normalizeAtomicBatchCommand on hand-built values", () => {
  const good = () => ({ version: 1, kind: "update", entity: normalizeAtomicBatchEntity(entity), id: "1", values: { title: "x" } })

  it("round-trips a constructed command into an equal, distinct, frozen copy", () => {
    const command = updateCommand({ entity, id: "1", values: { title: "x" }, expectedVersion: 2, condition: Predicate.eq("status", "open") })
    const copy = normalizeAtomicBatchCommand(command)
    expect(copy).toEqual(command)
    expect(copy).not.toBe(command)
    expect(Object.isFrozen(copy)).toBe(true)
  })

  it("accepts a well-formed hand-built command and freezes the copy, not the input", () => {
    const input = good()
    const copy = normalizeAtomicBatchCommand(input)
    expect(copy).toEqual(input)
    expect(Object.isFrozen(input)).toBe(false)
    expect(Object.isFrozen(copy)).toBe(true)
  })

  it.each([
    ["null", null], ["an array", []], ["a string", "insert"], ["no version", { kind: "cacheGeneration", tag: "t" }], ["a future version", { version: 2, kind: "cacheGeneration", tag: "t" }],
    ["a string version", { version: "1", kind: "cacheGeneration", tag: "t" }], ["no kind", { version: 1 }], ["an unknown kind", { version: 1, kind: "truncate" }],
    ["a legacy opaque kind", { version: 1, kind: "command", command: {} }], ["a symbol kind", { version: 1, kind: Symbol("insert") }], ["an unknown key", { ...good(), raw: "DROP TABLE" }],
    ["a symbol key", { ...good(), [Symbol("x")]: 1 }],
  ])("refuses %s", (_label, value) => bad(() => normalizeAtomicBatchCommand(value)))

  it("lists the closed set of kinds and guards write kinds", () => {
    expect([...ATOMIC_BATCH_COMMAND_KINDS]).toEqual(["insert", "update", "delete", "check", "audit", "outbox", "idempotencyCommit", "cacheGeneration"])
    expect(Object.isFrozen(ATOMIC_BATCH_COMMAND_KINDS)).toBe(true)
    expect(isAtomicBatchWriteCommand(insertCommand({ entity, values: { id: "1" } }))).toBe(true)
    expect(isAtomicBatchWriteCommand(updateCommand({ entity, id: "1", values: { title: "x" } }))).toBe(true)
    expect(isAtomicBatchWriteCommand(deleteCommand({ entity, id: "1" }))).toBe(true)
    expect(isAtomicBatchWriteCommand(cacheGenerationCommand("t"))).toBe(false)
    expect(isAtomicBatchWriteCommand(auditCommand({ id: "a", action: "x", resourceType: "t", resourceId: "1", actor: {} } as never))).toBe(false)
  })

  describe("adversarial input", () => {
    it("ignores a mutated-after-construction command: the mutation is refused or re-validated", () => {
      const forged = JSON.parse(JSON.stringify(updateCommand({ entity, id: "1", values: { title: "x" } }))) as { values: Record<string, unknown> }
      forged.values.secret = "injected"
      bad(() => normalizeAtomicBatchCommand(forged), /unknown field "secret"/)
    })

    it("refuses an inherited kind and an inherited values object (prototype tricks)", () => {
      const proto = { version: 1, kind: "cacheGeneration", tag: "t" }
      bad(() => normalizeAtomicBatchCommand(Object.create(proto)), /plain object/)
      const inheritedValues = Object.create({ title: "x" }) as object
      bad(() => insertCommand({ entity, values: inheritedValues as never }), /plain object|at least one field/)
      const polluted = { version: 1, kind: "update", entity: normalizeAtomicBatchEntity(entity), id: "1", values: { title: "x" } }
      Object.setPrototypeOf(polluted, { condition: Predicate.literal(false) })
      bad(() => normalizeAtomicBatchCommand(polluted), /plain object/)
    })

    it("does not read a __proto__ own key as a prototype and refuses it as a field", () => {
      const values = JSON.parse('{"__proto__": {"title": "x"}}') as Record<string, unknown>
      bad(() => insertCommand({ entity, values }), /unknown field "__proto__"/)
    })

    it("refuses accessors that change their answer between reads", () => {
      let reads = 0
      const evil = { version: 1, kind: "cacheGeneration" }
      Object.defineProperty(evil, "tag", { enumerable: true, get: () => (++reads === 1 ? "ok" : "") })
      bad(() => normalizeAtomicBatchCommand(evil), /data property/)
      expect(reads).toBe(0)
    })

    it("refuses a Proxy that lies about its keys or traps get", () => {
      const proxy = new Proxy(good(), { get: () => { throw new Error("trap") }, ownKeys: () => ["version", "kind"], getOwnPropertyDescriptor: () => ({ value: 1, enumerable: true, configurable: true, writable: true }) })
      expect(() => normalizeAtomicBatchCommand(proxy)).toThrow()
    })

    it("a frozen command mutated through Object.defineProperty is refused", () => {
      const command = updateCommand({ entity, id: "1", values: { title: "x" } })
      expect(() => Object.defineProperty(command, "kind", { value: "delete" })).toThrow(TypeError)
      expect(() => Object.setPrototypeOf(command, { condition: Predicate.literal(false) })).toThrow(TypeError)
    })
  })
})

describe("withAtomicBatchCondition", () => {
  it("replaces the condition and re-validates", () => {
    const command = updateCommand({ entity, id: "1", values: { title: "x" } })
    const next = withAtomicBatchCondition(command, Predicate.eq("status", "open"))
    expect(next.condition).toEqual(Predicate.eq("status", "open"))
    expect(Object.isFrozen(next)).toBe(true)
    expect(command.condition).toBeUndefined()
    expect(() => withAtomicBatchCondition(command, { kind: "bogus" } as never)).toThrow(ValidationError)
  })
})

describe("supportsSemanticAtomicBatch", () => {
  const base = { dialect: "x", capabilities: { interactiveTransactions: false, atomicBatch: false, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false }, repository: () => ({}) }
  it("needs the capability flag and the method", () => {
    const execute = async () => []
    expect(supportsSemanticAtomicBatch({ ...base, capabilities: { ...base.capabilities, semanticAtomicBatch: true }, executeSemanticAtomicBatch: execute } as never)).toBe(true)
    expect(supportsSemanticAtomicBatch({ ...base, capabilities: { ...base.capabilities, semanticAtomicBatch: true } } as never)).toBe(false)
    expect(supportsSemanticAtomicBatch({ ...base, executeSemanticAtomicBatch: execute } as never)).toBe(false)
    expect(supportsSemanticAtomicBatch({ ...base, capabilities: { ...base.capabilities, semanticAtomicBatch: false }, executeSemanticAtomicBatch: execute } as never)).toBe(false)
    expect(supportsSemanticAtomicBatch({ ...base, capabilities: { ...base.capabilities, atomicBatch: true } } as never)).toBe(false)
  })
})

describe("check command", () => {
  const entity = { name: "rows", versionField: "version", fields: ["id", "status", "version"] }

  it("is frozen, detached, a row command and not a write", () => {
    const command = checkCommand({ entity, id: "1", expectedVersion: 1, condition: Predicate.eq("status", "open") })
    expect(command).toMatchObject({ version: 1, kind: "check", id: "1", expectedVersion: 1, condition: { field: "status" } })
    expect(Object.isFrozen(command)).toBe(true)
    expect(isAtomicBatchRowCommand(command)).toBe(true)
    expect(isAtomicBatchWriteCommand(command)).toBe(false)
    expect(Object.keys(checkCommand({ entity, id: "1" }))).toEqual(["version", "kind", "entity", "id"])
    expect(withAtomicBatchCondition(command, Predicate.eq("status", "x")).condition).toEqual(Predicate.eq("status", "x"))
  })

  it("refuses unknown keys, values, a bad id or version, and a version on an unversioned entity", () => {
    const command = checkCommand({ entity, id: "1" })
    expect(() => normalizeAtomicBatchCommand({ ...command, values: { status: "x" } })).toThrow(/check command has unknown key "values"/)
    expect(() => checkCommand({ entity, id: "" })).toThrow(/id must be/)
    expect(() => checkCommand({ entity, id: "1", expectedVersion: -1 })).toThrow(/expectedVersion/)
    expect(() => checkCommand({ entity: { name: "rows", fields: ["id"] }, id: "1", expectedVersion: 1 })).toThrow(/no versionField/)
  })
})
