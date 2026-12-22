import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { createCachingSecretProvider, createSecretValue } from "@xonava/adapters/secrets"
import { CRUD } from "@xonava/adapters/http"
import { ConfigurationError, NotFoundError, PersistenceError, Predicate, ValidationError, encodeExecutionScopeId } from "@xonava/core/domain"
import { createEncryptedTemporalHistoryStore, createFieldEncryption, createSecretFieldKeys, reencryptFields, type FieldEncryption, type FieldKeySource } from "@xonava/core/encryption"
import { defineEntity } from "@xonava/core/entity"
import type { AuditSinkFactory, OutboxRecord, OutboxSinkFactory } from "@xonava/core/events"
import { insertCommand, updateCommand, type EntityDescriptor, type PersistenceProvider, type SemanticAtomicBatchProvider, type VersionedEntityDescriptor } from "@xonava/core/persistence"
import { secretReference, type SecretProvider, type SecretReference } from "@xonava/core/secrets"
import type { TemporalHistoryStore } from "@xonava/core/temporal"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "../../../adapters/src/http/__tests__/canonicalRequest.js"

/** A value that must appear nowhere in the database, the logs or the telemetry. */
export const MARKER = "plaintext-marker-zq"
export const ENC_ENTITY = "encPerson"

export interface Person { id: string; tenantId: string; name: string; secret: string | null; secretIndex: string | null; tags: readonly string[] | null; version: number }

export const personDescriptor: EntityDescriptor<Person> = {
  name: ENC_ENTITY, primaryKey: "id", tenantField: "tenantId", versionField: "version",
  fields: {
    id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" },
    secret: { type: "string", nullable: true, encrypted: { blindIndex: { field: "secretIndex" } } },
    secretIndex: { type: "string", nullable: true },
    tags: { type: "custom", durableCodec: "list", nullable: true, encrypted: true },
    version: { type: "number" },
  },
  durableCodecs: { list: { key: "list", encode: (value: unknown) => JSON.stringify(value), decode: (value: unknown) => JSON.parse(String(value)) as unknown, encodedSchema: { type: "string" } } },
}
/** The same table while existing plaintext is being migrated. */
export const migratingDescriptor: EntityDescriptor<Person> = {
  ...personDescriptor,
  fields: { ...personDescriptor.fields, secret: { type: "string", nullable: true, encrypted: { blindIndex: { field: "secretIndex" }, acceptPlaintext: true } } },
}

/** A versioned in-memory secret store: `rotate` adds a version, `destroy` removes a tenant's keys. */
export function keyStore() {
  const versions = new Map<string, Uint8Array[]>()
  const destroyed = new Set<string>()
  const reads: string[] = []
  const list = (key: string) => {
    let found = versions.get(key)
    if (!found) versions.set(key, found = [crypto.getRandomValues(new Uint8Array(32))])
    return found
  }
  const provider: SecretProvider = {
    async resolve(reference: SecretReference) {
      reads.push(`${reference.key}@${reference.version ?? "current"}`)
      const stored = list(reference.key)
      const version = reference.version ?? `v${stored.length}`
      const value = stored[Number(version.slice(1)) - 1]
      if (destroyed.has(reference.key) || !value) throw new NotFoundError("no such secret version")
      return createSecretValue({ value, version })
    },
  }
  const secrets = createCachingSecretProvider(provider, { maxEntries: 1000 })
  const keys: FieldKeySource = createSecretFieldKeys({ secrets, reference: (scope, version) => secretReference("memory", `${scope.purpose}/${scope.tenantId ?? "global"}`, version) })
  return {
    keys, reads,
    rotate: (key: string) => { list(key).push(crypto.getRandomValues(new Uint8Array(32))) },
    destroy: (key: string) => { destroyed.add(key); secrets.invalidate() },
  }
}

export interface FieldEncryptionDriver {
  /** A provider over the person table, registered with `descriptor`, sealing with `encryption`. */
  provider(encryption: FieldEncryption | undefined, descriptor?: EntityDescriptor<Person>): PersistenceProvider
  /** One stored row, read with raw SQL. */
  raw(id: string): Promise<{ secret: string | null; secret_index: string | null; tags: string | null; version: number } | null>
  setRaw(id: string, column: "secret" | "tags" | "tenant_id", value: string | null): Promise<void>
  insertPlaintext(id: string, tenantId: string, secret: string): Promise<void>
  /** Every column of every row of every table the suite writes: person, audit, outbox, idempotency and temporal history. */
  dump(): Promise<string>
  reset(): Promise<void>
  auditSinkFactory: AuditSinkFactory
  outboxSinkFactory: OutboxSinkFactory
  idempotencyPort(): unknown
  temporalStore(): TemporalHistoryStore
}

export const mapEncryptedOutboxRecord = (record: OutboxRecord): Record<string, unknown> => ({ eventType: record.type, eventVersion: record.version, aggregateType: record.aggregateType, aggregateId: record.aggregateId, payload: record.payload, occurredAt: record.occurredAt })

export function fieldEncryptionSuite(label: string, driver: FieldEncryptionDriver): void {
  const setup = (descriptor: EntityDescriptor<Person> = personDescriptor, store = keyStore()) => {
    const encryption = createFieldEncryption({ keys: store.keys })
    const provider = driver.provider(encryption, descriptor)
    const repository = provider.repository<Person>(descriptor as VersionedEntityDescriptor<Person>)
    return { store, encryption, provider, repository }
  }
  const person = (id: string, secret: string | null, tenantId = "t1") => ({ id, tenantId, name: "n", secret, tags: null, version: 1 }) as unknown as Person
  const scoped = (value: string, tenantId = "t1") => Predicate.and(Predicate.eq("secret", value), Predicate.eq("tenantId", tenantId))
  const find = async (repository: ReturnType<typeof setup>["repository"], filter: ReturnType<typeof Predicate.eq> | ReturnType<typeof scoped>) =>
    (await repository.findMany({ filter, sort: [{ field: "id", direction: "asc" }], pagination: { kind: "offset", page: 1, pageSize: 100 } })).rows.map((row) => row.id)
  const at = (version: number) => ({ optimisticConcurrency: { expectedVersion: version } }) as never

  describe(`${label}: field encryption`, () => {
    it("stores envelopes and blind indexes, returns plaintext and never the index", async () => {
      await driver.reset()
      const { repository } = setup()
      const inserted = await repository.insert({ ...person("p1", MARKER), tags: [`${MARKER}-tag`] })
      expect(inserted).toMatchObject({ secret: MARKER, tags: [`${MARKER}-tag`] })
      expect(inserted).not.toHaveProperty("secretIndex")
      const stored = (await driver.raw("p1"))!
      expect(stored.secret).toMatch(/^xenc1\./)
      expect(stored.tags).toMatch(/^xenc1\./)
      expect(stored.secret_index).toMatch(/^xbi1\./)
      expect(await driver.dump()).not.toContain(MARKER)
      const read = await repository.findById("p1")
      expect(read).toMatchObject({ secret: MARKER, tags: [`${MARKER}-tag`] })
      expect(read).not.toHaveProperty("secretIndex")
      const projected = await repository.findMany({ projection: { fields: ["secret"] }, pagination: { kind: "offset", page: 1, pageSize: 10 } })
      expect(projected.rows).toEqual([{ secret: MARKER }])
    })

    it("answers eq, neq and in through the blind index, and refuses everything else", async () => {
      await driver.reset()
      const { repository } = setup()
      for (const [id, secret] of [["p1", "one"], ["p2", "two"], ["p3", "one"], ["p4", null]] as const) await repository.insert(person(id, secret))
      await repository.insert(person("p5", "one", "t2"))
      expect(await find(repository, scoped("one"))).toEqual(["p1", "p3"])
      expect(await find(repository, Predicate.and(Predicate.neq("secret", "one"), Predicate.eq("tenantId", "t1")))).toEqual(["p2"])
      expect(await find(repository, Predicate.and(Predicate.in("secret", ["two", "none"]), Predicate.eq("tenantId", "t1")))).toEqual(["p2"])
      expect(await find(repository, Predicate.and(Predicate.isNull("secret"), Predicate.eq("tenantId", "t1")))).toEqual(["p4"])
      // Equal values in two tenants have unrelated indexes.
      expect((await driver.raw("p5"))!.secret_index).not.toBe((await driver.raw("p1"))!.secret_index)
      expect((await driver.raw("p3"))!.secret_index).toBe((await driver.raw("p1"))!.secret_index)
      expect((await driver.raw("p3"))!.secret).not.toBe((await driver.raw("p1"))!.secret)
      const filtered = (filter: Parameters<typeof find>[1]) => find(repository, filter)
      await expect(filtered(Predicate.and(Predicate.contains("secret", "o"), Predicate.eq("tenantId", "t1")))).rejects.toThrow(ValidationError)
      await expect(filtered(Predicate.and(Predicate.eq("tags", "x"), Predicate.eq("tenantId", "t1")))).rejects.toThrow(/preserved equality/)
      await expect(filtered(Predicate.eq("secretIndex", "x"))).rejects.toThrow(/blind index/)
      await expect(filtered(Predicate.eq("secret", "one"))).rejects.toThrow(ConfigurationError)
      await expect(repository.findMany({ sort: [{ field: "secret", direction: "asc" }] })).rejects.toThrow(ConfigurationError)
      await expect(repository.insert({ ...person("p9", "x"), secretIndex: "forged" })).rejects.toThrow(/blind index/)
    })

    it("fails closed for a value changed, moved to another field, row or tenant, or left as plaintext", async () => {
      await driver.reset()
      const { repository, store } = setup()
      await repository.insert({ ...person("p1", "one"), tags: ["a"] })
      await repository.insert(person("p2", "two"))
      const first = (await driver.raw("p1"))!
      const restore = () => driver.setRaw("p1", "secret", first.secret)
      const refused = () => expect(repository.findById("p1")).rejects.toThrow(PersistenceError)
      await driver.setRaw("p1", "secret", (await driver.raw("p2"))!.secret)
      await refused()
      await driver.setRaw("p1", "secret", first.tags)
      await refused()
      const middle = first.secret!.length - 10
      await driver.setRaw("p1", "secret", `${first.secret!.slice(0, middle)}${first.secret![middle] === "A" ? "B" : "A"}${first.secret!.slice(middle + 1)}`)
      await refused()
      await driver.setRaw("p1", "secret", first.secret!.replace(/^xenc1\.[^.]+/, `xenc1.${btoa("v9").replace(/=+$/, "")}`))
      await refused()
      await driver.setRaw("p1", "secret", "xenc1.broken")
      await refused()
      await driver.setRaw("p1", "secret", "one")
      await refused()
      await restore()
      await driver.setRaw("p1", "tenant_id", "t2")
      await refused()
      await driver.setRaw("p1", "tenant_id", "t1")
      expect((await repository.findById("p1"))!.secret).toBe("one")
      // A key source handing out another key for the same id.
      const other = keyStore()
      await expect(driver.provider(createFieldEncryption({ keys: other.keys })).repository<Person>(personDescriptor as VersionedEntityDescriptor<Person>).findById("p1")).rejects.toThrow(/does not authenticate/)
      store.destroy("encryption/t1")
      await expect(repository.findById("p1")).rejects.toThrow(/unknown or has been destroyed/)
    })

    it("refuses an encrypted entity on a provider without encryption, and a second descriptor without the declaration", async () => {
      await driver.reset()
      const bare = driver.provider(undefined)
      expect(() => bare.repository<Person>(personDescriptor as VersionedEntityDescriptor<Person>)).toThrow(/without fieldEncryption/)
      const { provider } = setup()
      const stripped = { ...personDescriptor, fields: { ...personDescriptor.fields, secret: { type: "string" as const, nullable: true } } }
      expect(() => provider.repository<Person>(stripped as VersionedEntityDescriptor<Person>)).toThrow(/other encrypted fields/)
    })

    it("writes by id and by filter, binding to the record, and refuses a write that cannot be bound", async () => {
      await driver.reset()
      const { repository } = setup()
      await repository.insert(person("p1", "one"))
      expect((await repository.update("p1", { secret: "two" }, at(1))).secret).toBe("two")
      expect(await find(repository, scoped("two"))).toEqual(["p1"])
      const returned = await repository.updateOneWhereReturning!(Predicate.and(Predicate.eq("id", "p1"), Predicate.eq("tenantId", "t1")), { secret: "three" }, at(2))
      expect(returned).toMatchObject({ secret: "three", version: 3 })
      expect((await repository.update("p1", { secret: null }, at(3))).secret).toBeNull()
      expect((await driver.raw("p1"))!.secret_index).toBeNull()
      await expect(repository.updateOneWhere!(Predicate.eq("name", "n"), { secret: "x" }, at(4))).rejects.toThrow(/one record at a time/)
      await expect(repository.update("absent", { secret: "x" }, at(1))).rejects.toThrow(/version mismatch/)
    })

    it("looks up one key per tenant for a page of rows", async () => {
      await driver.reset()
      const { repository, store } = setup()
      for (let index = 0; index < 50; index++) await repository.insert(person(`p${String(index).padStart(2, "0")}`, `s${index}`, index % 2 ? "t1" : "t2"))
      const lookups = vi.fn(store.keys.keyById)
      const fresh = driver.provider(createFieldEncryption({ keys: { currentKey: store.keys.currentKey, keyById: lookups } })).repository<Person>(personDescriptor as VersionedEntityDescriptor<Person>)
      const page = await fresh.findMany({ pagination: { kind: "offset", page: 1, pageSize: 50 } })
      expect(page.rows).toHaveLength(50)
      expect(lookups).toHaveBeenCalledTimes(2)
    })

    it("rotates without downtime, re-encrypting in bounded batches without losing a concurrent update", async () => {
      await driver.reset()
      const { repository, store, provider } = setup()
      for (const id of ["p1", "p2", "p3", "p4", "p5"]) await repository.insert(person(id, `${id}-value`))
      const before = (await driver.raw("p1"))!
      store.rotate("encryption/t1")
      store.rotate("index/t1")
      // Old values stay readable while the key cache still holds the old current key, and after.
      expect((await repository.findById("p1"))!.secret).toBe("p1-value")
      const keyOf = async (id: string) => (await driver.raw(id))!.secret!.split(".")[1]

      let raced = false
      const racing: PersistenceProvider = {
        ...provider,
        repository: ((descriptor: VersionedEntityDescriptor<Person>) => {
          const real = provider.repository<Person>(descriptor)
          return {
            ...real,
            updateOneWhere: async (...args: Parameters<NonNullable<typeof real.updateOneWhere>>) => {
              if (!raced) { raced = true; await repository.update("p1", { secret: "concurrent" }, at(1)) }
              return real.updateOneWhere!(...args)
            },
          }
        }) as PersistenceProvider["repository"],
      }
      const first = await reencryptFields({ persistence: racing, entity: personDescriptor, tenantId: "t1", limit: 2 })
      expect(first).toMatchObject({ scanned: 2, rewritten: 1, conflicts: 1, next: "p2", unreadable: [] })
      expect((await repository.findById("p1"))!.secret).toBe("concurrent")
      let after: string | null = first.next
      while (after !== null) after = (await reencryptFields({ persistence: provider, entity: personDescriptor, tenantId: "t1", limit: 2, after })).next
      // The concurrent writer may still have had the old key cached; one more pass moves its row.
      await reencryptFields({ persistence: provider, entity: personDescriptor, tenantId: "t1" })
      expect(await reencryptFields({ persistence: provider, entity: personDescriptor, tenantId: "t1" })).toMatchObject({ scanned: 5, rewritten: 0, conflicts: 0, unreadable: [] })
      for (const id of ["p1", "p2", "p5"]) expect(await keyOf(id)).not.toBe(before.secret!.split(".")[1])
      expect((await driver.raw("p2"))!.version).toBe(1)
      expect(await find(repository, scoped("p2-value"))).toEqual(["p2"])
      expect(await find(repository, scoped("concurrent"))).toEqual(["p1"])
    })

    it("matches both index keys while an index key is being rotated", async () => {
      await driver.reset()
      const store = keyStore()
      const rotating = createFieldEncryption({ keys: { currentKey: store.keys.currentKey, keyById: store.keys.keyById, previousIndexKeyIds: () => ["v1"] } })
      await setup(personDescriptor, store).repository.insert(person("p1", "one"))
      store.rotate("index/t1")
      const after = createFieldEncryption({ keys: { currentKey: (scope) => store.keys.currentKey(scope, { refresh: true }), keyById: store.keys.keyById, previousIndexKeyIds: () => ["v1"] } })
      const repository = driver.provider(after).repository<Person>(personDescriptor as VersionedEntityDescriptor<Person>)
      await repository.insert(person("p2", "one"))
      expect(await find(repository, scoped("one"))).toEqual(["p1", "p2"])
      expect(await find(repository, Predicate.and(Predicate.neq("secret", "one"), Predicate.eq("tenantId", "t1")))).toEqual([])
      expect(rotating).toBeDefined()
    })

    it("reads plaintext only in the declared migration mode, and the job finishes it", async () => {
      await driver.reset()
      await driver.insertPlaintext("p1", "t1", "legacy")
      const strict = setup()
      await expect(strict.repository.findById("p1")).rejects.toThrow(/not an envelope/)
      const { repository, provider } = setup(migratingDescriptor, strict.store)
      await repository.insert(person("p2", "legacy"))
      expect((await repository.findById("p1"))!.secret).toBe("legacy")
      expect(await find(repository, scoped("legacy"))).toEqual(["p1", "p2"])
      expect(await find(repository, Predicate.and(Predicate.neq("secret", "other"), Predicate.eq("tenantId", "t1")))).toEqual(["p1", "p2"])
      expect(await reencryptFields({ persistence: provider, entity: migratingDescriptor, tenantId: "t1" })).toMatchObject({ rewritten: 1 })
      expect(await reencryptFields({ persistence: provider, entity: migratingDescriptor, tenantId: "t1" })).toMatchObject({ rewritten: 0 })
      // The mode can now be removed.
      expect((await strict.repository.findById("p1"))!.secret).toBe("legacy")
      expect(await find(strict.repository, scoped("legacy"))).toEqual(["p1", "p2"])
      expect(await driver.dump()).not.toContain("legacy")
    })

    it("reports a row it cannot open instead of rewriting it", async () => {
      await driver.reset()
      const { repository, provider, store } = setup()
      await repository.insert(person("p1", "one"))
      await repository.insert(person("p2", "two"))
      await driver.setRaw("p1", "secret", (await driver.raw("p2"))!.secret)
      store.rotate("encryption/t1")
      expect(await reencryptFields({ persistence: provider, entity: personDescriptor, tenantId: "t1" })).toMatchObject({ rewritten: 1, unreadable: ["p1"] })
    })

    it("seals the values of a semantic atomic batch", async () => {
      await driver.reset()
      const { provider, repository } = setup()
      const ref = { name: ENC_ENTITY, primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: Object.keys(personDescriptor.fields) }
      const batch = provider as PersistenceProvider & SemanticAtomicBatchProvider
      await batch.executeSemanticAtomicBatch([insertCommand({ entity: ref, values: { id: "p1", tenantId: "t1", name: "n", secret: MARKER } })])
      await batch.executeSemanticAtomicBatch([updateCommand({ entity: ref, id: "p1", values: { secret: `${MARKER}-2` }, expectedVersion: 1, condition: scoped(MARKER) })])
      expect((await repository.findById("p1"))!.secret).toBe(`${MARKER}-2`)
      expect(await find(repository, scoped(`${MARKER}-2`))).toEqual(["p1"])
      expect(await driver.dump()).not.toContain(MARKER)
    })

    it("keeps plaintext out of the audit, outbox, idempotency and history tables, logs and telemetry, through the CRUD handlers", async () => {
      await driver.reset()
      const { store, provider, encryption } = setup()
      const logged: unknown[] = []
      const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args) }))
      const moduleKey = "enc.people"
      const definition = defineEntity<Person, z.infer<typeof body>, z.infer<ReturnType<typeof body.partial>>>({
        moduleKey, entity: personDescriptor, durableCodecs: personDescriptor.durableCodecs!, entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false,
        audit: { resource: "person", emitOn: ["create", "update", "delete"], includeValues: true, readAudit: false, auditGuarantee: "atomic" },
        filterableColumns: ["secret", "name"],
        validation: { createBody: body, updateBody: body.partial(), idParams: z.object({ id: z.string() }) },
      })
      const handlers = CRUD(definition as never, {
        adapterDeps: { assertValidCsrf: () => undefined, createIdempotencyPort: driver.idempotencyPort as never, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: async ({ moduleKey: key }: { moduleKey: string }) => allowAllAbacBundle(key), telemetry: { record: (event: unknown) => { logged.push(event) } } } as never,
        requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: "t1" }), moduleKey),
        scope: { scope: "tenant" },
        createPersistence: () => provider,
        auditSinkFactory: (_context: unknown, persistence?: PersistenceProvider) => driver.auditSinkFactory.create(persistence!),
        outboxSinkFactory: (_context: unknown, persistence?: PersistenceProvider) => driver.outboxSinkFactory.create(persistence!),
        getCacheAdapter: () => Promise.reject(new Error("cache is disabled")),
      })
      const request = (method: string, path: string, payload?: unknown, headers: Record<string, string> = {}) => new Request(`https://example.test${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) })
      const create = () => handlers.create(request("POST", "/people", { name: "ada", secret: MARKER, tags: JSON.stringify([`${MARKER}-tag`]) }, { "idempotency-key": "create-1" }))
      const created = await create()
      expect(created.status, await created.clone().text()).toBe(201)
      const row = await created.json() as { id: string; secret: string }
      expect(row).toMatchObject({ secret: MARKER })
      expect(row).not.toHaveProperty("secretIndex")
      const replay = await create()
      expect(await replay.json()).toEqual(row)
      const updated = await handlers.update(request("PATCH", `/people/${row.id}`, { secret: `${MARKER}-2` }, { "idempotency-key": "update-1", "if-match": '"1"' }), { params: Promise.resolve({ id: row.id }) })
      expect(updated.status, await updated.clone().text()).toBe(200)
      const filters = encodeURIComponent(JSON.stringify({ logic: "AND", conditions: [{ field: "secret", operator: "eq", value: `${MARKER}-2` }] }))
      const listed = await handlers.list(request("GET", `/people?filters=${filters}`))
      expect(listed.status, await listed.clone().text()).toBe(200)
      expect(JSON.stringify(await listed.json())).toContain(`"${MARKER}-2"`)
      const contains = encodeURIComponent(JSON.stringify({ logic: "AND", conditions: [{ field: "secret", operator: "contains", value: "x" }] }))
      expect((await handlers.list(request("GET", `/people?filters=${contains}`))).status).toBe(400)
      expect((await handlers.list(request("GET", `/people?sorting=${encodeURIComponent(JSON.stringify([{ id: "secret" }]))}`))).status).toBe(400)
      // A refused write and a failing read must not report the value either.
      expect((await handlers.create(request("POST", "/people", { name: 7, secret: MARKER }, { "idempotency-key": "create-2" }))).status).toBe(400)

      const history = createEncryptedTemporalHistoryStore(driver.temporalStore(), encryption)
      const resource = { scopeId: encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" }), entityType: "person", entityId: row.id }
      const revision = await history.append({ ...resource, kind: "created", occurredAt: new Date("2024-01-01T00:00:00.000Z"), state: { secret: MARKER } })
      expect(revision.state).toEqual({ secret: MARKER })
      await history.saveSnapshot({ ...resource, revision: 1, occurredAt: new Date("2024-01-02T00:00:00.000Z"), state: { secret: MARKER } })
      expect((await history.latestSnapshot(resource, new Date("2025-01-01T00:00:00.000Z")))!.state).toEqual({ secret: MARKER })
      expect((await history.revisions(resource, { afterRevision: 0, asOf: new Date("2025-01-01T00:00:00.000Z"), limit: 10 })).items[0]!.state).toEqual({ secret: MARKER })

      const dump = await driver.dump()
      expect(dump).toContain("person.created")
      expect(dump).toContain("[masked]")
      expect(dump).toContain("xdoc1.")
      expect(dump).not.toContain(MARKER)
      expect(dump).not.toContain(btoa(MARKER).slice(0, 16))
      expect(JSON.stringify(logged)).not.toContain(MARKER)
      for (const spy of spies) spy.mockRestore()

      // Without the tenant's key the replay, the history and the rows are unreadable.
      store.destroy("encryption/t1")
      expect((await create()).status).toBe(500)
      await expect(history.latestSnapshot(resource, new Date("2025-01-01T00:00:00.000Z"))).rejects.toThrow(PersistenceError)
    })
  })
}

const body = z.object({ name: z.string(), secret: z.string().nullable(), tags: z.string().nullable().optional() })
