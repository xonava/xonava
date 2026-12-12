import { describe, expect, it } from "vitest"
import { ConfigurationError, PersistenceError, Predicate, ValidationError, type PredicateNode } from "@xonava/core/domain"
import type { CompiledEntityDefinition } from "@xonava/core/entity"
import { insertCommand, type PersistenceProvider, type SemanticAtomicBatchProvider, type VersionedEntityDescriptor } from "@xonava/core/persistence"
import type { DurableCodec, DurableCodecRegistry } from "@xonava/core/serialization"
import { CRUD } from "../../../adapters/src/http/crud.js"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "../../../adapters/src/http/__tests__/canonicalRequest.js"
import { inMemoryIdempotencyPort } from "../../tests/inMemoryIdempotencyPort"

/**
 * Durable codecs on a real database. Each runner declares two tables of the same shape, in its dialect, both served
 * through `defineDrizzleEntity`: `codec_items`, whose `price`, `paidAt` and `memo` columns are custom fields with
 * durable codecs, and `plain_items`, whose columns are plain text and hold exactly the encoded form. Columns: `id`
 * (text primary key), `tenantId`, `label` (NOT NULL), `price` (nullable text), `paidAt` (NOT NULL text), `memo`
 * (nullable text) and `version` (integer NOT NULL).
 */
export const CODEC_ENTITY = "codecItem"
export const PLAIN_ENTITY = "plainItem"
export const PARENT_ENTITY = "codecParent"

/** The parent entity of the include scenario: a tenant-scoped row whose `items` relation targets the codec entity through `parentId`. */
export const parentOptions = (target: () => unknown) => ({
  moduleKey: "durable.parents",
  entityScope: { kind: "tenant" },
  policy: { skipCapabilityCheck: true },
  cache: false,
  audit: false,
  routes: { create: false, update: false, delete: false },
  listDefaults: { sortColumn: "id" },
  sortableColumns: ["id"],
  relations: { items: { kind: "one-to-many", target, localKey: "id", targetKey: "parentId" } },
  includes: { list: ["items"], detail: ["items"] },
}) as const

/** A non-negative amount of cents, as a bigint stored as 20 zero-padded digits: the text sorts like the number. */
export const centsCodec: DurableCodec<bigint, string> = {
  key: "cents",
  encode(value) {
    if (typeof value !== "bigint" || value < 0n || value >= 10n ** 20n) throw new RangeError("not a cents amount")
    return value.toString().padStart(20, "0")
  },
  decode(value) {
    if (typeof value !== "string" || !/^\d{20}$/.test(value)) throw new RangeError("not stored cents")
    return BigInt(value)
  },
  preserves: { equality: true, order: true },
  encodedSchema: { type: "string", pattern: "^\\d{20}$" },
}
/** An instant stored as its fixed-width UTC ISO text. */
export const instantCodec: DurableCodec<Date, string> = {
  key: "instant",
  encode(value) {
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new RangeError("not an instant")
    return value.toISOString()
  },
  decode(value) {
    const date = new Date(String(value))
    if (typeof value !== "string" || Number.isNaN(date.getTime()) || date.toISOString() !== value) throw new RangeError("not a stored instant")
    return date
  },
  preserves: { equality: true, order: true },
  encodedSchema: { type: "string", format: "date-time" },
}
/** A list of strings stored as JSON text: nothing about the text says anything about the list, so nothing is preserved. */
export const memoCodec: DurableCodec<readonly string[], string> = {
  key: "memo",
  encode: (value) => JSON.stringify(value),
  decode: (value) => JSON.parse(String(value)) as string[],
  encodedSchema: { type: "string" },
}
export const durableCodecs: DurableCodecRegistry = { cents: centsCodec as DurableCodec, instant: instantCodec as DurableCodec, memo: memoCodec as DurableCodec }

export const codecFields = {
  price: { type: "custom", durableCodec: "cents", nullable: true },
  paidAt: { type: "custom", durableCodec: "instant" },
  memo: { type: "custom", durableCodec: "memo", nullable: true },
} as const

/** Options both entities share; the codec entity adds {@link codecFields} and {@link durableCodecs}, the plain one does not. */
export const durableOptions = {
  moduleKey: "durable.items",
  entityScope: { kind: "tenant" },
  policy: { skipCapabilityCheck: true },
  cache: false,
  audit: false,
  filterableColumns: ["label", "price", "paidAt"],
  sortableColumns: ["label", "price", "paidAt"],
} as const

export interface DurableCodecRow { id: string; tenantId: string; label: string; price: bigint | null; paidAt: Date; memo: readonly string[] | null; version: number }
export interface PlainRow { id: string; tenantId: string; label: string; price: string | null; paidAt: string; memo: string | null; version: number }
export type StoredText = { price: string | null; paid_at: string; memo: string | null }

export interface DurableCodecDriver {
  parent: Pick<CompiledEntityDefinition<{ id: string }>, "entity">
  /** Inserts a parent row for the tenant. */
  writeParent(id: string, tenantId: string): Promise<void>
  /** Points a codec-table row at a parent, with raw SQL. */
  setParent(id: string, parentId: string): Promise<void>
  codec: Pick<CompiledEntityDefinition<DurableCodecRow>, "entity">
  plain: Pick<CompiledEntityDefinition<PlainRow>, "entity">
  provider(): PersistenceProvider
  /** The stored text of one row, read with raw SQL so no codec is involved. */
  stored(table: "codec" | "plain", id: string): Promise<StoredText | null>
  count(table: "codec" | "plain"): Promise<number>
  /** Inserts a codec-table row with the given price text, bypassing every codec. */
  writeRawCodecRow(id: string, tenantId: string, price: string): Promise<void>
}

const TENANT = "tenant-1"
const at = (minute: number) => new Date(Date.UTC(2024, 0, 1, 0, minute, 0, 0))
const cents = (value: number): string => String(value).padStart(20, "0")
const SEED = [
  { id: "r1", label: "alpha", price: 500n, minute: 3 },
  { id: "r2", label: "bravo", price: 100n, minute: 1 },
  { id: "r3", label: "charlie", price: 9_000_000_000_000n, minute: 2 },
  { id: "r4", label: "delta", price: null, minute: 5 },
  { id: "r5", label: "echo", price: 500n, minute: 4 },
] as const

const json = (method: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request("https://example.test/items", { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { ...(method === "GET" ? {} : { "idempotency-key": `integration-${crypto.randomUUID()}` }), "content-type": "application/json", ...headers } })
const filterQuery = (...conditions: Array<{ field: string; operator: string; value?: unknown }>) => new Request(`https://example.test/items?filters=${encodeURIComponent(JSON.stringify({ logic: "AND", conditions }))}`, { method: "GET", headers: { "content-type": "application/json" } })
const occ = (expectedVersion: number) => ({ optimisticConcurrency: { expectedVersion } }) as never
const idsOf = (rows: ReadonlyArray<{ id: string }>) => rows.map((row) => row.id)

export function durableCodecSuite(label: string, driver: DurableCodecDriver): void {
  const codecRepo = () => driver.provider().repository<DurableCodecRow>(driver.codec.entity as VersionedEntityDescriptor<DurableCodecRow>)
  const plainRepo = () => driver.provider().repository<PlainRow>(driver.plain.entity as VersionedEntityDescriptor<PlainRow>)
  const page = { kind: "offset" as const, page: 1, pageSize: 50 }

  async function seed(tenantId: string): Promise<void> {
    for (const row of SEED) {
      await codecRepo().insert({ id: row.id, tenantId, label: row.label, price: row.price, paidAt: at(row.minute), memo: null, version: 1 } as never)
      await plainRepo().insert({ id: row.id, tenantId, label: row.label, price: row.price === null ? null : cents(Number(row.price)), paidAt: at(row.minute).toISOString(), memo: null, version: 1 } as never)
    }
  }
  const handlers = (tenantId: string) => CRUD(driver.codec as never, {
    adapterDeps: { assertValidCsrf: () => undefined, createIdempotencyPort: inMemoryIdempotencyPort, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: ({ moduleKey }: { moduleKey: string }) => allowAllAbacBundle(moduleKey) },
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId }), durableOptions.moduleKey),
    scope: { scope: "tenant" },
    createPersistence: () => driver.provider(),
    getCacheAdapter: () => Promise.reject(new Error("cache is disabled")),
  } as never)

  describe(`${label}: durable codecs`, () => {
    it("stores the encoded form and reads the domain form back, for create, read, update and list", async () => {
      const tenant = `${TENANT}-${crypto.randomUUID()}`
      const repo = codecRepo()
      const created = await repo.insert({ id: `c-${crypto.randomUUID()}`, tenantId: tenant, label: "ledger", price: 1234n, paidAt: at(7), memo: ["a", "b"], version: 1 } as never)
      expect(created).toMatchObject({ price: 1234n, paidAt: at(7), memo: ["a", "b"] })
      expect(await driver.stored("codec", created.id)).toEqual({ price: cents(1234), paid_at: at(7).toISOString(), memo: '["a","b"]' })

      const read = await repo.findById(created.id)
      expect(read).toMatchObject({ price: 1234n, paidAt: at(7), memo: ["a", "b"] })
      expect(typeof read!.price).toBe("bigint")
      expect(read!.paidAt).toBeInstanceOf(Date)

      const updated = await repo.update(created.id, { price: 99n, paidAt: at(8) } as never, occ(1))
      expect(updated).toMatchObject({ price: 99n, paidAt: at(8) })
      expect(await driver.stored("codec", created.id)).toEqual({ price: cents(99), paid_at: at(8).toISOString(), memo: '["a","b"]' })

      const listed = await repo.findMany({ filter: Predicate.eq("tenantId", tenant), pagination: page })
      expect(listed.rows.map((row) => row.price)).toEqual([99n])
      expect(await repo.update(created.id, { price: null } as never, occ(2))).toMatchObject({ price: null })
      expect((await driver.stored("codec", created.id))!.price).toBeNull()
    })

    it("answers filters, sorts and keyset pages on preserved fields exactly like the equivalent plain entity", async () => {
      const tenant = `${TENANT}-${crypto.randomUUID()}`
      await seed(tenant)
      const scope = Predicate.eq("tenantId", tenant)
      const queries: Array<{ name: string; filter: PredicateNode; sort: Array<{ field: string; direction: "asc" | "desc" }> }> = [
        { name: "eq", filter: Predicate.and(scope, Predicate.eq("price", cents(500))), sort: [{ field: "id", direction: "asc" }] },
        { name: "neq", filter: Predicate.and(scope, Predicate.neq("price", cents(500))), sort: [{ field: "id", direction: "asc" }] },
        { name: "in", filter: Predicate.and(scope, Predicate.in("price", [cents(100), cents(500)])), sort: [{ field: "id", direction: "asc" }] },
        { name: "gt", filter: Predicate.and(scope, Predicate.gt("price", cents(100))), sort: [{ field: "id", direction: "asc" }] },
        { name: "lte", filter: Predicate.and(scope, Predicate.lte("price", cents(500))), sort: [{ field: "id", direction: "asc" }] },
        { name: "between", filter: Predicate.and(scope, Predicate.between("price", [cents(100), cents(500)])), sort: [{ field: "id", direction: "asc" }] },
        { name: "isNull", filter: Predicate.and(scope, Predicate.isNull("price")), sort: [{ field: "id", direction: "asc" }] },
        { name: "isNotNull", filter: Predicate.and(scope, Predicate.isNotNull("price")), sort: [{ field: "id", direction: "asc" }] },
        { name: "instant range", filter: Predicate.and(scope, Predicate.gte("paidAt", at(2).toISOString()), Predicate.lt("paidAt", at(5).toISOString())), sort: [{ field: "paidAt", direction: "desc" }] },
        { name: "sort price desc, id", filter: scope, sort: [{ field: "price", direction: "desc" }, { field: "id", direction: "asc" }] },
        { name: "sort price asc, id", filter: scope, sort: [{ field: "price", direction: "asc" }, { field: "id", direction: "asc" }] },
        { name: "sort paidAt", filter: scope, sort: [{ field: "paidAt", direction: "asc" }] },
      ]
      for (const query of queries) {
        const codec = await codecRepo().findMany({ filter: query.filter, sort: query.sort, pagination: page })
        const plain = await plainRepo().findMany({ filter: query.filter, sort: query.sort, pagination: page })
        expect(idsOf(codec.rows), query.name).toEqual(idsOf(plain.rows))
        expect(codec.rowCount, query.name).toBe(plain.rowCount)
      }
      expect(idsOf((await codecRepo().findMany({ filter: Predicate.and(scope, Predicate.gt("price", cents(100))), sort: [{ field: "id", direction: "asc" }], pagination: page })).rows)).toEqual(["r1", "r3", "r5"])
      expect(idsOf((await codecRepo().findMany({ filter: Predicate.and(scope, Predicate.isNotNull("price")), sort: [{ field: "price", direction: "desc" }, { field: "id", direction: "asc" }], pagination: page })).rows).slice(0, 2)).toEqual(["r3", "r1"])

      const sort = [{ field: "paidAt", direction: "asc" as const }, { field: "id", direction: "asc" as const }]
      const walk = async (repo: { findMany(query: never): Promise<{ rows: Array<{ id: string; paidAt: unknown }> }> }, values: (row: { id: string; paidAt: unknown }) => unknown[]) => {
        const seen: string[] = []
        let cursor: unknown[] | undefined
        for (let step = 0; step < 5; step += 1) {
          const result = await repo.findMany({ filter: scope, sort, pagination: { kind: "cursor", direction: "after", limit: 2, ...(cursor ? { values: cursor } : {}) } } as never)
          if (result.rows.length === 0) break
          seen.push(...idsOf(result.rows))
          cursor = values(result.rows[result.rows.length - 1]!)
        }
        return seen
      }
      const viaCodec = await walk(codecRepo() as never, (row) => [(row.paidAt as Date).toISOString(), row.id])
      const viaPlain = await walk(plainRepo() as never, (row) => [row.paidAt, row.id])
      expect(viaCodec).toEqual(viaPlain)
      expect(viaCodec).toEqual(["r2", "r3", "r1", "r5", "r4"])
    })

    it("refuses a predicate or sort the codec does not preserve, and a literal that is not the canonical encoded form", async () => {
      const repo = codecRepo()
      for (const filter of [Predicate.eq("memo", "[]"), Predicate.in("memo", ["[]"]), Predicate.gt("memo", "[]"), Predicate.contains("price", "1"), Predicate.startsWith("paidAt", "2024")]) {
        await expect(repo.findMany({ filter, pagination: page }), JSON.stringify(filter)).rejects.toBeInstanceOf(ConfigurationError)
      }
      await expect(repo.findMany({ sort: [{ field: "memo", direction: "asc" }], pagination: page })).rejects.toBeInstanceOf(ConfigurationError)
      await expect(repo.findMany({ filter: Predicate.eq("price", "100"), pagination: page })).rejects.toBeInstanceOf(ValidationError)
      await expect(repo.findMany({ filter: Predicate.eq("price", 100), pagination: page })).rejects.toBeInstanceOf(ValidationError)
      // IS NULL does not look inside the value, so a codec never has to preserve anything for it.
      await expect(repo.findMany({ filter: Predicate.isNull("memo"), pagination: page })).resolves.toBeDefined()
    })

    it("fails closed on a value the codec rejects: nothing is written, and an existing row is unchanged", async () => {
      const tenant = `${TENANT}-${crypto.randomUUID()}`
      const repo = codecRepo()
      const before = await driver.count("codec")
      await expect(repo.insert({ id: `bad-${crypto.randomUUID()}`, tenantId: tenant, label: "x", price: -1n, paidAt: at(1), memo: null, version: 1 } as never)).rejects.toThrow()
      await expect(repo.insert({ id: `bad-${crypto.randomUUID()}`, tenantId: tenant, label: "x", price: 1n, paidAt: new Date("nope"), memo: null, version: 1 } as never)).rejects.toThrow()
      await expect(repo.insert({ id: `bad-${crypto.randomUUID()}`, tenantId: tenant, label: "x", price: "12" as never, paidAt: at(1), memo: null, version: 1 } as never)).rejects.toThrow()
      expect(await driver.count("codec")).toBe(before)

      const id = `ok-${crypto.randomUUID()}`
      await repo.insert({ id, tenantId: tenant, label: "x", price: 5n, paidAt: at(1), memo: null, version: 1 } as never)
      await expect(repo.update(id, { price: -5n, label: "changed" } as never, occ(1))).rejects.toThrow()
      expect(await driver.stored("codec", id)).toEqual({ price: cents(5), paid_at: at(1).toISOString(), memo: null })
      expect(await repo.findById(id)).toMatchObject({ label: "x", price: 5n })
    })

    it("reports a stored value the codec cannot decode as a persistence fault, never as a value", async () => {
      const tenant = `${TENANT}-${crypto.randomUUID()}`
      const codecId = `raw-${crypto.randomUUID()}`
      await driver.writeRawCodecRow(codecId, tenant, "garbage")
      const error = await codecRepo().findById(codecId).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(PersistenceError)
      expect(String((error as Error).message)).not.toContain("garbage")
    })

    it("serves the wire (encoded) form through the CRUD routes and refuses bodies and filters the codec cannot honour", async () => {
      const tenant = `${TENANT}-${crypto.randomUUID()}`
      const crud = handlers(tenant)
      const created = await crud.create(json("POST", { label: "http", price: cents(250), paidAt: at(9).toISOString() }))
      expect(created.status, await created.clone().text()).toBe(201)
      const body = await created.json() as { id: string; price: string; paidAt: string; memo: unknown }
      expect(body).toMatchObject({ price: cents(250), paidAt: at(9).toISOString() })
      expect(await driver.stored("codec", body.id)).toMatchObject({ price: cents(250), paid_at: at(9).toISOString() })

      const detail = await crud.detail(json("GET"), { id: body.id })
      expect(detail.status, await detail.clone().text()).toBe(200)
      expect(await detail.json()).toMatchObject({ id: body.id, price: cents(250), paidAt: at(9).toISOString() })

      for (const refused of [{ label: "x", price: "250", paidAt: at(9).toISOString() }, { label: "x", price: cents(1), paidAt: "2024-01-01" }, { label: "x", price: 5, paidAt: at(9).toISOString() }]) {
        expect((await crud.create(json("POST", refused))).status, JSON.stringify(refused)).toBe(400)
      }
      const patched = await crud.update(json("PATCH", { price: cents(300) }, { "if-match": '"1"' }), { params: Promise.resolve({ id: body.id }) })
      expect(patched.status, await patched.clone().text()).toBe(200)
      expect(await patched.json()).toMatchObject({ price: cents(300), version: 2 })

      const hit = await crud.list(filterQuery({ field: "price", operator: "gte", value: cents(300) }))
      expect(hit.status, await hit.clone().text()).toBe(200)
      const listed = await hit.json() as { data?: Array<{ id: string }>; rows?: Array<{ id: string }> }
      expect(idsOf(listed.data ?? listed.rows ?? [])).toEqual([body.id])
      expect((await crud.list(filterQuery({ field: "price", operator: "eq", value: "300" }))).status).toBe(400)
      expect((await crud.list(filterQuery({ field: "price", operator: "contains", value: "3" }))).status).toBe(400)
      expect((await crud.list(filterQuery({ field: "memo", operator: "eq", value: "[]" }))).status).toBeGreaterThanOrEqual(400)
    })

    it("returns the codec fields of an included entity in the wire form over HTTP, and in the domain form through its repository", async () => {
      const tenant = `${TENANT}-${crypto.randomUUID()}`
      const parentId = crypto.randomUUID()
      await driver.writeParent(parentId, tenant)
      const first = await codecRepo().insert({ id: `i-${crypto.randomUUID()}`, tenantId: tenant, label: "one", price: 250n, paidAt: at(4), memo: ["x"], version: 1 } as never)
      await codecRepo().insert({ id: `i-${crypto.randomUUID()}`, tenantId: tenant, label: "unrelated", price: 1n, paidAt: at(5), memo: null, version: 1 } as never)
      await driver.setParent(first.id, parentId)

      const parents = CRUD(driver.parent as never, {
        adapterDeps: { assertValidCsrf: () => undefined, createIdempotencyPort: inMemoryIdempotencyPort, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: ({ moduleKey }: { moduleKey: string }) => allowAllAbacBundle(moduleKey) },
        requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: tenant }), parentOptions(() => undefined).moduleKey),
        scope: { scope: "tenant" },
        createPersistence: () => driver.provider(),
        getCacheAdapter: () => Promise.reject(new Error("cache is disabled")),
      } as never)
      const detail = await parents.detail(new Request(`https://example.test/parents/${parentId}?include=items`, { method: "GET" }), { id: parentId })
      expect(detail.status, await detail.clone().text()).toBe(200)
      const body = await detail.json() as { items: Array<Record<string, unknown>> }
      expect(body.items).toHaveLength(1)
      expect(body.items[0]).toMatchObject({ id: first.id, price: cents(250), paidAt: at(4).toISOString(), memo: '["x"]' })
      const list = await parents.list(new Request("https://example.test/parents?include=items", { method: "GET" }))
      expect(list.status, await list.clone().text()).toBe(200)
      const listed = await list.json() as { data?: Array<{ items: Array<Record<string, unknown>> }>; rows?: Array<{ items: Array<Record<string, unknown>> }> }
      expect((listed.data ?? listed.rows ?? [])[0]!.items[0]).toMatchObject({ price: cents(250), paidAt: at(4).toISOString() })

      const viaRepository = await codecRepo().findMany({ filter: Predicate.eq("parentId", parentId), pagination: page })
      expect(viaRepository.rows).toHaveLength(1)
      expect(viaRepository.rows[0]).toMatchObject({ price: 250n, paidAt: at(4), memo: ["x"] })
    })

    it("applies a semantic atomic command in the encoded form, and a value that is not canonical commits nothing", async () => {
      // PostgreSQL, MySQL and D1 all offer the semantic batch: a provider that does not fails this test instead of skipping it.
      const provider = driver.provider() as unknown as SemanticAtomicBatchProvider
      expect(provider.capabilities.semanticAtomicBatch).toBe(true)
      expect(typeof provider.executeSemanticAtomicBatch).toBe("function")
      const tenant = `${TENANT}-${crypto.randomUUID()}`
      const entity = { name: CODEC_ENTITY, primaryKey: "id", versionField: "version", tenantField: "tenantId", fields: ["id", "tenantId", "label", "price", "paidAt", "memo", "version"] }
      const good = `sem-${crypto.randomUUID()}`
      await provider.executeSemanticAtomicBatch([insertCommand({ entity, values: { id: good, tenantId: tenant, label: "sem", price: cents(77), paidAt: at(3).toISOString(), memo: null, version: 1 } })])
      expect(await driver.stored("codec", good)).toEqual({ price: cents(77), paid_at: at(3).toISOString(), memo: null })
      expect(await codecRepo().findById(good)).toMatchObject({ price: 77n, paidAt: at(3) })

      const before = await driver.count("codec")
      const bad = [
        { price: "77" },
        { price: 77 },
        { paidAt: "2024-01-01" },
      ]
      for (const override of bad) {
        await expect(provider.executeSemanticAtomicBatch([
          insertCommand({ entity, values: { id: `sem-${crypto.randomUUID()}`, tenantId: tenant, label: "ok", price: cents(1), paidAt: at(1).toISOString(), memo: null, version: 1 } }),
          insertCommand({ entity, values: { id: `sem-${crypto.randomUUID()}`, tenantId: tenant, label: "bad", price: cents(2), paidAt: at(2).toISOString(), memo: null, version: 1, ...override } }),
        ]), JSON.stringify(override)).rejects.toThrow()
      }
      expect(await driver.count("codec")).toBe(before)
    })
  })
}
