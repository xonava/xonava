import { describe, expect, it } from "vitest"
import { ConfigurationError, PersistenceError, UnavailableError } from "../../domain/errors"
import { encodeExecutionScopeId } from "../../domain/executionScope"
import type { EntityDescriptor, PersistenceProvider } from "../../persistence/provider"
import { secretReference, type SecretReference } from "../../secrets/secrets"
import type { TemporalHistoryStore, TemporalRevision, TemporalSnapshot } from "../../temporal/types"
import { createFieldEncryption } from "../fieldEncryption"
import { createSecretFieldKeys } from "../keys"
import { reencryptFields } from "../reencrypt"
import { withFieldEncryption } from "../repository"
import { createEncryptedTemporalHistoryStore } from "../temporal"
import { docEntity, memoryKeys, memoryRepository, type Doc, type Row } from "./support"

const migrating: EntityDescriptor<Doc> = { ...docEntity, fields: { ...docEntity.fields, secret: { type: "string", nullable: true, encrypted: { blindIndex: { field: "secretIndex" }, acceptPlaintext: true } } } }

function setup(entity: EntityDescriptor<Doc> = docEntity, rows: Row[] = []) {
  const keys = memoryKeys()
  const encryption = createFieldEncryption({ keys: keys.source })
  const storage = memoryRepository(rows)
  const views: unknown[] = []
  const persistence = { capabilities: { fieldEncryption: encryption, maxPageSize: 100 }, repository: (descriptor: unknown) => { views.push(descriptor); return storage.repository } } as unknown as PersistenceProvider
  const wrapped = withFieldEncryption(storage.repository, entity as never, encryption)
  const add = (id: string, secret: string | null, tenantId = "t1") => wrapped.insert({ id, tenantId, name: "n", secret, note: null, version: 1 })
  const run = (extra: Record<string, unknown> = {}) => reencryptFields({ persistence, entity, tenantId: "t1", ...extra })
  return { ...storage, keys, persistence, wrapped, add, run, views }
}

describe("reencryptFields", () => {
  it("rewrites in bounded batches, only what is not current, without touching versions", async () => {
    const { add, run, keys, wrapped, views } = setup()
    for (const id of ["a", "b", "c", "d"]) await add(id, `${id}!`)
    await add("e", null)
    await add("x", "other", "t2")
    await expect(run()).resolves.toEqual({ scanned: 5, rewritten: 0, conflicts: 0, unreadable: [], next: null })
    keys.rotate("encryption/t1")
    await expect(run({ limit: 2 })).resolves.toEqual({ scanned: 2, rewritten: 2, conflicts: 0, unreadable: [], next: "b" })
    await expect(run({ limit: 2, after: "b" })).resolves.toEqual({ scanned: 2, rewritten: 2, conflicts: 0, unreadable: [], next: "d" })
    await expect(run({ limit: 2, after: "d" })).resolves.toEqual({ scanned: 1, rewritten: 0, conflicts: 0, unreadable: [], next: null })
    await expect(wrapped.findById("c")).resolves.toMatchObject({ secret: "c!" })
    expect(views.at(-1)).not.toHaveProperty("versionField")
  })

  it("rewrites a value whose blind index alone is under an old key", async () => {
    const { add, run, keys, rows } = setup()
    await add("a", "one")
    const before = { ...rows[0]! }
    keys.rotate("index/t1")
    await expect(run()).resolves.toMatchObject({ rewritten: 1 })
    expect(rows[0]!.secretIndex).not.toBe(before.secretIndex)
    rows[0]!.secretIndex = null
    await expect(run()).resolves.toMatchObject({ rewritten: 1 })
    expect(rows[0]!.secretIndex).toMatch(/^xbi1\./)
  })

  it("counts a row another writer changed as a conflict and leaves it", async () => {
    const { add, run, keys, rows, repository, wrapped } = setup()
    await add("a", "one")
    keys.rotate("encryption/t1")
    const real = repository.updateOneWhere.bind(repository)
    let raced = false
    repository.updateOneWhere = async (...args) => {
      if (!raced) { raced = true; await wrapped.update("a", { secret: "concurrent" }) }
      return real(...args)
    }
    await expect(run()).resolves.toMatchObject({ rewritten: 0, conflicts: 1 })
    await expect(wrapped.findById("a")).resolves.toMatchObject({ secret: "concurrent" })
    expect(rows).toHaveLength(1)
  })

  it("encrypts plaintext of a migration, and reports what it cannot open", async () => {
    const { run, rows, wrapped, add, keys } = setup(migrating, [{ id: "a", tenantId: "t1", name: "n", secret: "legacy", note: null, version: 1 }])
    await expect(run()).resolves.toMatchObject({ rewritten: 1, unreadable: [] })
    expect(rows[0]!.secret).toMatch(/^xenc1\./)
    await expect(wrapped.findById("a")).resolves.toMatchObject({ secret: "legacy" })
    await add("b", "two")
    rows[1]!.secret = rows[0]!.secret
    keys.rotate("encryption/t1")
    await expect(run()).resolves.toMatchObject({ rewritten: 1, unreadable: ["b"] })
    expect(rows[1]!.secret).toMatch(/^xenc1\./)
  })

  it("reports a row whose stored value is malformed and goes on with the rest", async () => {
    const { add, run, rows, keys, wrapped } = setup()
    await add("a", "one")
    await add("b", "two")
    rows[0]!.secret = "xenc1.broken"
    keys.rotate("encryption/t1")
    await expect(run()).resolves.toEqual({ scanned: 2, rewritten: 1, conflicts: 0, unreadable: ["a"], next: null })
    expect(rows[0]!.secret).toBe("xenc1.broken")
    await expect(wrapped.findById("b")).resolves.toMatchObject({ secret: "two" })
  })

  it.each(["xbi1.broken", "", "text", "xenc1.djE.AAAA.AAAA"])("computes a malformed blind index again (%j)", async (broken) => {
    const { add, run, rows } = setup()
    await add("a", "one")
    const index = rows[0]!.secretIndex
    rows[0]!.secretIndex = broken
    await expect(run()).resolves.toMatchObject({ rewritten: 1, unreadable: [] })
    expect(rows[0]!.secretIndex).toBe(index)
  })

  it("stops on an outage of the index key alone", async () => {
    const { add, run, keys } = setup()
    await add("a", "one")
    const current = keys.source.currentKey.bind(keys.source)
    keys.source.currentKey = async (scope, options) => { if (scope.purpose === "index") throw new UnavailableError("down"); return current(scope, options) }
    await expect(run()).rejects.toThrow(UnavailableError)
  })

  it("stops on an outage instead of reporting the row", async () => {
    const { add, run, keys } = setup()
    await add("a", "one")
    keys.rotate("encryption/t1")
    keys.source.keyById = async () => { throw new UnavailableError("down") }
    await expect(run()).rejects.toThrow(UnavailableError)
  })

  it("refuses a request it cannot run", async () => {
    const { persistence, run } = setup()
    for (const limit of [0, -1, 1.5, 101]) await expect(run({ limit })).rejects.toThrow(ConfigurationError)
    await expect(reencryptFields({ persistence, entity: docEntity })).rejects.toThrow(/pass the tenantId/)
    const platform = { ...docEntity, tenantField: undefined } as unknown as EntityDescriptor<Doc>
    await expect(reencryptFields({ persistence, entity: platform, tenantId: "t1" })).rejects.toThrow(/remove tenantId/)
    await expect(reencryptFields({ persistence, entity: platform })).resolves.toMatchObject({ scanned: 0 })
    await expect(reencryptFields({ persistence, entity: { name: "p", fields: { id: { type: "string" } } } as never })).rejects.toThrow(/needs encrypted fields/)
    await expect(reencryptFields({ persistence: { capabilities: {} } as never, entity: docEntity, tenantId: "t1" })).rejects.toThrow(/needs encrypted fields/)
    const readOnly = { capabilities: persistence.capabilities, repository: () => ({}) } as unknown as PersistenceProvider
    await expect(reencryptFields({ persistence: readOnly, entity: docEntity, tenantId: "t1" })).rejects.toThrow(/updateOneWhere/)
  })
})

describe("createSecretFieldKeys", () => {
  const scope = { tenantId: "t1", purpose: "encryption" as const }
  const bytes = new Uint8Array(32).fill(9)
  const provider = (value: string | Uint8Array, version: string | undefined = "2", dispose?: () => void) => {
    const asked: SecretReference[] = []
    return { asked, resolve: async (reference: SecretReference) => { asked.push(reference); return { value, ...(version === undefined ? {} : { version }), ...(dispose ? { dispose } : {}) } } }
  }
  const reference = (target: { purpose: string }, version?: string) => secretReference("memory", target.purpose, version)

  it("reads bytes or base64 text, names the key by the secret version and disposes the value", async () => {
    let disposed = 0
    for (const value of [bytes, Buffer.from(bytes).toString("base64"), `${Buffer.from(bytes).toString("base64url")}\n`]) {
      const keys = createSecretFieldKeys({ secrets: provider(value, "2", () => { disposed++ }), reference })
      await expect(keys.currentKey(scope)).resolves.toEqual({ id: "2", material: bytes })
      await expect(keys.keyById(scope, "2")).resolves.toEqual({ id: "2", material: bytes })
    }
    expect(disposed).toBe(6)
    expect(createSecretFieldKeys({ secrets: provider(bytes), reference })).not.toHaveProperty("previousIndexKeyIds")
  })

  it("asks for the version, refreshes on request and passes previous ids on", async () => {
    const secrets = provider(bytes)
    let refreshed = 0
    const previousIndexKeyIds = () => ["1"]
    const keys = createSecretFieldKeys({ secrets: { ...secrets, refresh: async (target) => { refreshed++; return secrets.resolve(target) } }, reference, previousIndexKeyIds })
    await keys.currentKey(scope)
    await keys.keyById(scope, "2")
    expect(refreshed).toBe(0)
    await keys.currentKey(scope, { refresh: true })
    expect(refreshed).toBe(1)
    expect(secrets.asked[1]!.version).toBe("2")
    expect(keys.previousIndexKeyIds).toBe(previousIndexKeyIds)
  })

  it("refuses a provider without versions or that ignores them, and material of another size", async () => {
    await expect(createSecretFieldKeys({ secrets: { resolve: async () => ({ value: bytes }) }, reference }).currentKey(scope)).rejects.toThrow(/reports no version/)
    await expect(createSecretFieldKeys({ secrets: provider(bytes, "3"), reference }).keyById(scope, "2")).rejects.toThrow(/requested key version/)
    for (const bad of [new Uint8Array(31), "short", "***", ""]) await expect(createSecretFieldKeys({ secrets: provider(bad), reference }).currentKey(scope)).rejects.toThrow(ConfigurationError)
    for (const options of [{ reference }, { secrets: {}, reference }, { secrets: provider(bytes) }]) expect(() => createSecretFieldKeys(options as never)).toThrow(ConfigurationError)
  })
})

describe("createEncryptedTemporalHistoryStore", () => {
  const resource = { scopeId: encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" }), entityType: "doc", entityId: "a" }
  const at = new Date("2024-01-01T00:00:00.000Z")
  function setupHistory() {
    const revisions: TemporalRevision[] = []
    const snapshots: TemporalSnapshot[] = []
    const inner: TemporalHistoryStore = {
      append: async (revision) => { const stored = { ...revision, revision: revisions.length + 1 }; revisions.push(stored); return stored },
      saveSnapshot: async (snapshot) => { snapshots.push(snapshot) },
      latestSnapshot: async (target) => snapshots.findLast((item) => item.entityId === target.entityId) ?? null,
      revisions: async () => ({ items: revisions, hasMore: false }),
    }
    const keys = memoryKeys()
    return { revisions, snapshots, inner, keys, store: createEncryptedTemporalHistoryStore(inner, createFieldEncryption({ keys: keys.source })) }
  }

  it("seals every state, returns it opened and leaves a deletion empty", async () => {
    const { store, revisions, snapshots } = setupHistory()
    const state = { secret: "marker-value" }
    await expect(store.append({ ...resource, kind: "created", occurredAt: at, state })).resolves.toMatchObject({ revision: 1, state })
    await store.append({ ...resource, kind: "deleted", occurredAt: at, state: null })
    await store.saveSnapshot({ ...resource, revision: 1, occurredAt: at, state })
    await expect(store.latestSnapshot(resource, at)).resolves.toMatchObject({ state })
    await expect(store.latestSnapshot({ ...resource, entityId: "none" }, at)).resolves.toBeNull()
    expect((await store.revisions(resource, { afterRevision: 0, asOf: at, limit: 10 })).items.map((item) => item.state)).toEqual([state, null])
    expect(JSON.stringify([revisions, snapshots])).not.toContain("marker-value")
    expect(revisions[0]!.state).toEqual({ $xonavaSealed: expect.stringMatching(/^xdoc1\./) })
  })

  it("refuses an unsealed state, a state of another resource and a destroyed key", async () => {
    const { store, snapshots, inner, keys } = setupHistory()
    await store.saveSnapshot({ ...resource, revision: 1, occurredAt: at, state: { a: 1 } })
    await inner.saveSnapshot({ ...resource, entityId: "b", revision: 1, occurredAt: at, state: snapshots[0]!.state })
    await expect(store.latestSnapshot({ ...resource, entityId: "b" }, at)).rejects.toThrow(PersistenceError)
    await inner.saveSnapshot({ ...resource, entityId: "c", revision: 1, occurredAt: at, state: { a: 1 } })
    await expect(store.latestSnapshot({ ...resource, entityId: "c" }, at)).rejects.toThrow(/not sealed/)
    keys.destroy("encryption/t1")
    await expect(store.latestSnapshot(resource, at)).rejects.toThrow(PersistenceError)
  })

  it("seals a platform resource under the platform key", async () => {
    const { store, keys } = setupHistory()
    await store.saveSnapshot({ ...resource, scopeId: encodeExecutionScopeId({ kind: "platform", platformKey: "main" }), revision: 1, occurredAt: at, state: { a: 1 } })
    expect(keys.lookups).toEqual(["current encryption/-"])
  })
})
