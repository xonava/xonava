import { describe, expect, it } from "vitest"
import { defineEntityLiveTopics, liveEntityKey, type LiveBus } from "@xonava/core/live"
import { crudWriteLive, storedRecordId } from "../shared"

const bus = {} as LiveBus

describe("the signal of a generated write", () => {
  it("names the entity as its topics do, with and without a namespace, and the record of the receipt", () => {
    for (const entity of [{ name: "Order" }, { name: "Order", namespace: "eu" }]) {
      const ref = { moduleKey: "sales", entity }
      const signal = crudWriteLive(ref, bus).changed
      const change = signal({ result: null, resource: { entity: "sales", id: "1" }, context: {} as never })!
      expect(change).toEqual({ entity: ref, ids: ["1"] }); expect(liveEntityKey(change.entity)).toBe(liveEntityKey(ref))
      expect(signal({ result: null, context: {} as never })).toEqual({ entity: ref })
      expect(defineEntityLiveTopics([{ entity: ref, list: () => true, record: () => true }])).toHaveLength(2)
    }
    expect(() => crudWriteLive({ moduleKey: "m".repeat(5_000), entity: { name: "x" } }, bus)).toThrow()
  })

  it("takes the record's own primary key, whatever its name and type, and the request's id where there is none", () => {
    const id = (existing: object, primaryKey?: string) => storedRecordId(primaryKey === undefined ? {} : { primaryKey }, { id: "asked", existing })
    expect(id({ id: "own" })).toBe("own"); expect(id({ id: "no", code: "own" }, "code")).toBe("own")
    expect(id({ id: 7 })).toBe("7"); expect(id({ id: 7n })).toBe("7"); expect(id({ id: { a: 1 } })).toBe("asked"); expect(id({})).toBe("asked")
  })
})
