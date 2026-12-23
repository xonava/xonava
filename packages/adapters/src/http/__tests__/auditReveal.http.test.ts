import { describe, expect, it } from "vitest"
import { z } from "zod"
import { ledgerDefinition, ledgerHarness } from "./durableCodecFixture"

const definition = ledgerDefinition({
  entity: {
    name: "ledger", primaryKey: "id", tenantField: "tenantId", versionField: "version",
    fields: { id: { type: "string" }, tenantId: { type: "string" }, version: { type: "number" }, legalName: { type: "string" }, profile: { type: "json" }, email: { type: "string" } },
  },
  audit: { resource: "ledger", includeValues: true, fieldClassification: { legalName: "reveal", profile: "reveal" } },
  validation: {
    createBody: z.strictObject({ legalName: z.string(), profile: z.any(), email: z.string() }),
    updateBody: z.strictObject({ legalName: z.string(), profile: z.any(), email: z.string() }).partial(),
    idParams: z.object({ id: z.string() }),
  },
  filterableColumns: [], sortableColumns: [], listDefaults: {},
})

const legalName = "Acme 2026-04-01 Ltd"
const profile = { address: "1 High Street", effective: ["2026-04-01", { note: "billing@example.test", apiKey: "k-1", passwordHint: "p-1" }] }
const kept = { address: "1 High Street", effective: ["2026-04-01", { note: "billing@example.test", apiKey: "[redacted]", passwordHint: "[redacted]" }] }
const send = (method: string, body?: unknown, version = 1, key = `k-${method}`) =>
  new Request("http://localhost/ledger/l1", { method, headers: { "content-type": "application/json", "idempotency-key": key, "if-match": `"${version}"` }, ...(body ? { body: JSON.stringify(body) } : {}) })

describe("audit reveal on CRUD writes", () => {
  it("keeps revealed fields on create, update and delete, and redacts the rest as before", async () => {
    const { handlers, audit } = ledgerHarness({ definition })
    const created = await handlers.create(send("POST", { legalName, profile, email: "a@example.test" }))
    expect(created.status).toBe(201)
    const { id } = await created.json() as { id: string }
    const at = () => ({ params: Promise.resolve({ id }) })
    const updated = await handlers.update(send("PATCH", { legalName: `${legalName} II`, email: "b@example.test" }), at())
    expect([updated.status, updated.status === 200 ? "" : await updated.text()]).toEqual([200, ""])
    expect((await handlers.delete(send("DELETE", undefined, 2), at())).status).toBeLessThan(300)
    const plain = JSON.parse(JSON.stringify(audit)) as Array<{ oldValue: Record<string, unknown> | null; newValue: Record<string, unknown> | null }>
    expect(plain).toHaveLength(3)
    expect(plain[0]!.newValue).toMatchObject({ legalName, profile: kept, email: "[Redacted]" })
    expect(plain[1]!.oldValue).toMatchObject({ legalName, email: "[Redacted]" })
    expect(plain[1]!.newValue).toMatchObject({ legalName: `${legalName} II`, profile: kept })
    expect(plain[2]!.oldValue).toMatchObject({ legalName: `${legalName} II`, profile: kept, email: "[Redacted]" })
  })
})
