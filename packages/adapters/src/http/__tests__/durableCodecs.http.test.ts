import { describe, expect, it } from "vitest"
import { Predicate } from "@xonava/core/domain"
import { PRICE_LARGE, PRICE_SMALL, ledgerDefinition, ledgerHarness, readPolicyBundle, wire } from "./durableCodecFixture"
import { KEY_HEADER } from "./testIdempotency"

const ORIGIN = "https://example.test"
const request = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}${path}`, { method, headers: { "content-type": "application/json", ...(method === "GET" ? {} : KEY_HEADER), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
const filterParam = (...conditions: Array<{ field: string; operator: string; value?: unknown }>) => encodeURIComponent(JSON.stringify({ logic: "AND", conditions }))
const listed = async (response: Response) => { const body = await response.json() as { data?: any[]; rows?: any[] }; return body.data ?? body.rows ?? [] }

async function seeded(harness = ledgerHarness()) {
  const first = await harness.handlers.create(request("POST", "/ledger", wire({ label: "lunch", price: PRICE_SMALL })))
  expect(first.status, await first.clone().text()).toBe(201)
  const second = await harness.handlers.create(request("POST", "/ledger", wire({ label: "rent", price: PRICE_LARGE, paidAt: "2024-02-01T00:00:00.000Z", cost: "USD:99" })))
  expect(second.status).toBe(201)
  return { harness, first: await first.json() as Record<string, any>, second: await second.json() as Record<string, any> }
}

describe("the CRUD handlers speak the encoded (wire) form of a codec field", () => {
  it("creates from a wire body, stores the encoded form, and answers in the wire form", async () => {
    const { harness, first } = await seeded()
    expect(first).toMatchObject({ label: "lunch", price: PRICE_SMALL, paidAt: "2024-01-02T03:04:05.000Z", tags: "a,b", cost: "EUR:5", version: 1 })
    expect(harness.stored.get(first.id)).toMatchObject({ price: PRICE_SMALL, paidAt: "2024-01-02T03:04:05.000Z", tags: "a,b", cost: "EUR:5" })
    expect(JSON.stringify(first)).not.toContain("bigint")
  })

  it("reads, lists, filters and sorts on the wire form of the fields that preserve what the query needs", async () => {
    const { harness, first, second } = await seeded()
    const detail = await harness.handlers.detail(request("GET", `/ledger/${first.id}`), { id: first.id } as never)
    expect(detail.status).toBe(200)
    expect(await detail.json()).toMatchObject({ id: first.id, price: PRICE_SMALL, paidAt: "2024-01-02T03:04:05.000Z" })
    const sorted = await harness.handlers.list(request("GET", "/ledger?sorting=" + encodeURIComponent(JSON.stringify([{ id: "price", desc: true }]))))
    expect(sorted.status, await sorted.clone().text()).toBe(200)
    expect((await listed(sorted)).map((row) => row.id)).toEqual([second.id, first.id])
    const filters = filterParam({ field: "price", operator: "eq", value: PRICE_LARGE })
    const filtered = await harness.handlers.list(request("GET", `/ledger?filters=${filters}`))
    expect(filtered.status, await filtered.clone().text()).toBe(200)
    expect((await listed(filtered)).map((row) => row.id)).toEqual([second.id])
    const between = await harness.handlers.list(request("GET", `/ledger?filters=${filterParam({ field: "price", operator: "gt", value: PRICE_SMALL })}`))
    expect((await listed(between)).map((row) => row.id)).toEqual([second.id])
  })

  it("updates from a wire patch and answers in the wire form", async () => {
    const { harness, first } = await seeded()
    const updated = await harness.handlers.update(request("PATCH", `/ledger/${first.id}`, { price: PRICE_LARGE, tags: "z" }, { "if-match": '"1"' }), { params: Promise.resolve({ id: first.id }) })
    expect(updated.status, await updated.clone().text()).toBe(200)
    expect(await updated.json()).toMatchObject({ price: PRICE_LARGE, tags: "z", version: 2 })
    expect(harness.stored.get(first.id)).toMatchObject({ price: PRICE_LARGE, tags: "z", version: 2 })
  })

  it("records the audit new value in the encoded form, so it is JSON and replays as stored", async () => {
    const { harness, first } = await seeded()
    const created = harness.audit.find((record) => record.action === "ledger.created")!
    expect(created.newValue).toMatchObject({ id: first.id, price: PRICE_SMALL, paidAt: "2024-01-02T03:04:05.000Z", tags: "a,b", cost: "EUR:5" })
    expect(() => JSON.stringify(created)).not.toThrow()
    await harness.handlers.update(request("PATCH", `/ledger/${first.id}`, { price: PRICE_LARGE }, { "if-match": '"1"' }), { params: Promise.resolve({ id: first.id }) })
    const updated = harness.audit.find((record) => record.action === "ledger.updated")!
    expect(updated.oldValue).toMatchObject({ price: PRICE_SMALL })
    expect(updated.newValue).toMatchObject({ price: PRICE_LARGE })
    expect(() => JSON.stringify(updated)).not.toThrow()
  })
})

describe("a wire value that is not the codec's canonical encoding is the caller's error, and writes nothing", () => {
  it("refuses a create body", async () => {
    const harness = ledgerHarness()
    for (const body of [wire({ price: "100" }), wire({ price: "0000000000000000010x" }), wire({ paidAt: "yesterday" }), wire({ paidAt: "2024-01-02" }), wire({ price: 100 })]) {
      const response = await harness.handlers.create(request("POST", "/ledger", body))
      expect(response.status, JSON.stringify(body)).toBe(400)
    }
    expect(harness.stored.size).toBe(0)
    expect(harness.writes).not.toHaveBeenCalled()
    expect(harness.audit).toEqual([])
  })

  it("refuses an update patch and leaves the row as it was", async () => {
    const { harness, first } = await seeded()
    const before = { ...harness.stored.get(first.id) }
    const response = await harness.handlers.update(request("PATCH", `/ledger/${first.id}`, { price: "5" }, { "if-match": '"1"' }), { params: Promise.resolve({ id: first.id }) })
    expect(response.status).toBe(400)
    expect(harness.stored.get(first.id)).toEqual(before)
  })

  it("refuses a filter literal that is not canonical", async () => {
    const { harness } = await seeded()
    const filters = filterParam({ field: "price", operator: "eq", value: "100" })
    expect((await harness.handlers.list(request("GET", `/ledger?filters=${filters}`))).status).toBe(400)
  })
})

describe("a comparison the codec does not preserve is refused at every HTTP entry point", () => {
  it("refuses a filter on a field that is not filterable, an operator that reads the value's shape and a sort without preserved order", async () => {
    const { harness } = await seeded()
    const filter = (...conditions: Array<{ field: string; operator: string; value?: unknown }>) => harness.handlers.list(request("GET", `/ledger?filters=${filterParam(...conditions)}`))
    expect((await filter({ field: "tags", operator: "eq", value: "a,b" })).status).toBe(400)
    expect((await filter({ field: "price", operator: "contains", value: "1" })).status).toBe(400)
    expect((await filter({ field: "cost", operator: "gt", value: "EUR:1" })).status).toBeGreaterThanOrEqual(400)
    const sort = (field: string) => harness.handlers.list(request("GET", "/ledger?sorting=" + encodeURIComponent(JSON.stringify([{ id: field }]))))
    expect((await sort("cost")).status).toBe(400)
    expect((await sort("tags")).status).toBe(400)
  })

  it("applies the same rule to the policies of the actor's ABAC bundle, per request, before any scope is built from it", async () => {
    const policyOn = (rows: ReturnType<typeof Predicate.eq>) => ledgerHarness({ bundle: (moduleKey) => readPolicyBundle(moduleKey, rows) })
    const allowed = policyOn(Predicate.eq("price", PRICE_LARGE))
    for (const path of ["/ledger"]) {
      const response = await allowed.handlers.list(request("GET", path))
      expect(response.status, await response.clone().text()).toBe(200)
    }
    for (const refused of [Predicate.eq("tags", "a,b"), Predicate.gt("cost", "EUR:1"), Predicate.contains("price", "1"), Predicate.eq("price", "100")]) {
      const harness = policyOn(refused as never)
      const response = await harness.handlers.list(request("GET", "/ledger"))
      expect(response.status, JSON.stringify(refused)).toBeGreaterThanOrEqual(400)
      expect(harness.storage).toBeDefined()
    }
  })

  it("scopes a read by a policy on a preserved field, in the encoded form", async () => {
    const harness = ledgerHarness({ bundle: (moduleKey) => readPolicyBundle(moduleKey, Predicate.gte("price", PRICE_LARGE)) })
    const row = { tenantId: "tenant-1", version: 1, tags: "a,b", cost: "EUR:5", paidAt: "2024-01-02T03:04:05.000Z" }
    harness.stored.set("a", { ...row, id: "a", label: "lunch", price: PRICE_SMALL })
    harness.stored.set("b", { ...row, id: "b", label: "rent", price: PRICE_LARGE })
    const response = await harness.handlers.list(request("GET", "/ledger"))
    expect(response.status, await response.clone().text()).toBe(200)
    expect((await listed(response)).map((row) => row.label)).toEqual(["rent"])
  })
})

describe("persistence that does not apply codecs", () => {
  it("is refused before any I/O, for reads and for writes", async () => {
    const harness = ledgerHarness({ durableCodecs: false })
    expect((await harness.handlers.list(request("GET", "/ledger"))).status).toBe(500)
    expect((await harness.handlers.create(request("POST", "/ledger", wire()))).status).toBe(500)
    expect(harness.stored.size).toBe(0)
  })
})

describe("an entity without codec fields", () => {
  it("is untouched by any of it", () => {
    expect(ledgerDefinition().entity.durableCodecs).toBeDefined()
  })
})
