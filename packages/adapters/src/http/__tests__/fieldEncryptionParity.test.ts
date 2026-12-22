import { describe, expect, it } from "vitest"
import { createFieldEncryption, createSecretFieldKeys, withFieldEncryption } from "@xonava/core/encryption"
import type { EntityDescriptor, PersistenceProvider } from "@xonava/core/persistence"
import { secretReference } from "@xonava/core/secrets"
import { createSecretValue } from "../../secrets"
import { docDescriptor, listPaths, projectingMemory, pushdownApp, scenarios, seedDocs, seedPeople, type DocRow, type Row, type Scenario } from "./abacProjectionFixture"

/**
 * ABAC conditions, masking and projection pushdown over encrypted fields: the matrix of the pushdown tests answered once by
 * plain columns and once by sealed ones, byte for byte. `owner`, `classification` (policy conditions and filters) and `body`
 * (masked, omitted and projected) are encrypted.
 */
const encrypted = {
  ...docDescriptor,
  fields: {
    ...docDescriptor.fields,
    owner: { type: "string", nullable: true, encrypted: { blindIndex: { field: "ownerIndex" } } },
    ownerIndex: { type: "string", nullable: true },
    classification: { type: "string", nullable: true, encrypted: { blindIndex: { field: "classificationIndex" } } },
    classificationIndex: { type: "string", nullable: true },
    body: { type: "string", encrypted: true },
  },
} as unknown as EntityDescriptor<DocRow>

const encryption = createFieldEncryption({
  keys: createSecretFieldKeys({
    secrets: { resolve: async (reference) => createSecretValue({ value: new Uint8Array(32).fill(reference.key.length), version: reference.version ?? "1" }) },
    reference: (scope, version) => secretReference("memory", `${scope.purpose}/${scope.tenantId}`, version),
  }),
})

async function sealedProvider() {
  const tables: Record<string, Row[]> = { pd_doc: [], pd_person: seedPeople.map((row) => ({ ...row })) }
  const insert = withFieldEncryption({ insert: async (row: Row) => { tables.pd_doc!.push(row); return row } }, encrypted as never, encryption)
  for (const doc of seedDocs) await insert.insert({ ...doc })
  const memory = projectingMemory(tables)
  const persistence = {
    ...memory.persistence,
    capabilities: { ...memory.persistence.capabilities, fieldEncryption: encryption },
    repository: (entity: EntityDescriptor<Row>) => withFieldEncryption(memory.persistence.repository(entity as never), entity as never, encryption),
  } as unknown as PersistenceProvider
  return { persistence, tables }
}

const answer = async (response: Response) => ({ status: response.status, body: await response.text() })
const filter = (conditions: unknown[]) => `filters=${encodeURIComponent(JSON.stringify({ logic: "AND", conditions }))}`
const queries = [
  filter([{ field: "owner", operator: "eq", value: "ann" }]),
  filter([{ field: "owner", operator: "neq", value: "ann" }]),
  filter([{ field: "owner", operator: "in", value: ["ann", "cy"] }]),
  filter([{ field: "classification", operator: "isNull" }]),
  filter([{ field: "classification", operator: "eq", value: "public" }, { field: "status", operator: "eq", value: "open" }]),
]

describe("encrypted fields answer like plain ones", () => {
  const app = (provider: () => PersistenceProvider, scenario: Scenario | undefined, docEntity?: EntityDescriptor<DocRow>) => {
    const built = pushdownApp({ provider, scenario, ...(docEntity ? { docEntity } : {}) })
    return (path: string) => built.docHandlers.list(built.get(path))
  }

  for (const scenario of scenarios.filter((candidate) => !candidate.full)) {
    it(`masking, conditions, filters and projection: ${scenario.name}`, async () => {
      const plain = projectingMemory({ pd_doc: seedDocs.map((row) => ({ ...row })), pd_person: seedPeople.map((row) => ({ ...row })) })
      const sealed = await sealedProvider()
      expect(JSON.stringify(sealed.tables.pd_doc)).not.toContain("wide-")
      const expected = app(() => plain.persistence, scenario)
      const actual = app(() => sealed.persistence, scenario, encrypted)
      let served = 0, compared = 0
      for (const path of [...listPaths(), ...queries.map((query) => `/docs?pageSize=20&${query}`), "/docs?pageSize=5&include=author"]) {
        const reference = await answer(await expected(path))
        expect(await answer(await actual(path)), path).toEqual(reference)
        compared++
        if (reference.status === 200) served++
      }
      expect(compared).toBeGreaterThan(80)
      // The scenario that denies every field to queries refuses most requests, the same way on both sides.
      expect(served).toBeGreaterThan(scenario.refusesFields ? 0 : 50)
    })
  }

  it("refuses a sort or an operator the sealed column cannot answer", async () => {
    const sealed = await sealedProvider()
    const list = app(() => sealed.persistence, undefined, encrypted)
    for (const query of [`sorting=${encodeURIComponent(JSON.stringify([{ id: "owner" }]))}`, filter([{ field: "owner", operator: "contains", value: "an" }]), filter([{ field: "ownerIndex", operator: "eq", value: "x" }])]) {
      expect((await list(`/docs?${query}`)).status, query).toBe(400)
    }
  })
})
