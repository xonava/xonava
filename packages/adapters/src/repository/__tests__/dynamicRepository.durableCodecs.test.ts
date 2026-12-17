import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import type { DurableCodec } from "@xonava/core/serialization"
import { internalRepositoryForDescriptor } from "../dynamicRepository"

const cents: DurableCodec<bigint, string> = { key: "cents", encode: (value) => String(value).padStart(6, "0"), decode: (value) => BigInt(String(value)) }
const codecEntity = { name: "ledger", primaryKey: "id", fields: { id: { type: "string" }, price: { type: "custom", durableCodec: "cents" } }, durableCodecs: { cents: cents as DurableCodec } } as never
const plainEntity = { name: "plain", primaryKey: "id", fields: { id: { type: "string" } } } as never

function provider(durableCodecs: boolean | undefined, inserted: unknown[] = []) {
  const repository = { findById: async () => ({ id: "a", price: 5n }), insert: async (data: unknown) => { inserted.push(data); return data } }
  return { capabilities: { ...(durableCodecs === undefined ? {} : { durableCodecs }) }, repository: () => repository } as never
}

describe("internalRepositoryForDescriptor with durable codec fields", () => {
  it("returns the provider's repository unchanged for an entity without codec fields, whatever the provider declares", () => {
    const p = provider(undefined)
    expect(internalRepositoryForDescriptor(p, plainEntity)).toBe((p as { repository(): object }).repository())
  })

  it("refuses a provider that does not declare it applies codecs, naming the entity", () => {
    for (const declared of [undefined, false]) {
      expect(() => internalRepositoryForDescriptor(provider(declared), codecEntity)).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining(`Entity "ledger" has durable-codec fields, which this persistence provider does not apply`) }))
    }
  })

  it("returns the wire view: encoded rows out, decoded values in", async () => {
    const inserted: unknown[] = []
    const repository = internalRepositoryForDescriptor(provider(true, inserted), codecEntity) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    expect(await repository.findById!("a")).toEqual({ id: "a", price: "000005" })
    await repository.insert!({ id: "b", price: "000009" })
    expect(inserted).toEqual([{ id: "b", price: 9n }])
  })
})
