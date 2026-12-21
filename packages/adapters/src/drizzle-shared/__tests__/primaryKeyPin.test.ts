import { describe, expect, it } from "vitest"
import { Predicate } from "@xonava/core/domain"
import { filterPinsPrimaryKey } from "../primaryKeyPin"

describe("filterPinsPrimaryKey", () => {
  const pinned = Predicate.eq("id", "a")
  it("accepts a key equality, alone or under nested ANDs", () => {
    expect(filterPinsPrimaryKey(pinned, "id")).toBe(true)
    expect(filterPinsPrimaryKey(Predicate.and(Predicate.eq("x", 1), pinned), "id")).toBe(true)
    expect(filterPinsPrimaryKey(Predicate.and(Predicate.eq("x", 1), Predicate.and(Predicate.eq("y", 2), pinned)), "id")).toBe(true)
    expect(filterPinsPrimaryKey(Predicate.eq("name", "a"), "name")).toBe(true)
  })
  it("refuses every shape that can match more than one row", () => {
    expect(filterPinsPrimaryKey(Predicate.eq("other", "a"), "id")).toBe(false)
    expect(filterPinsPrimaryKey(Predicate.eq("id", null), "id")).toBe(false)
    expect(filterPinsPrimaryKey(Predicate.neq("id", "a"), "id")).toBe(false)
    expect(filterPinsPrimaryKey(Predicate.in("id", ["a", "b"]), "id")).toBe(false)
    expect(filterPinsPrimaryKey(Predicate.gt("id", "a"), "id")).toBe(false)
    expect(filterPinsPrimaryKey(Predicate.or(pinned, Predicate.eq("id", "b")), "id")).toBe(false)
    expect(filterPinsPrimaryKey(Predicate.and(Predicate.or(pinned, Predicate.eq("x", 1)), Predicate.eq("y", 1)), "id")).toBe(false)
    expect(filterPinsPrimaryKey(Predicate.not(pinned), "id")).toBe(false)
    expect(filterPinsPrimaryKey(Predicate.and(), "id")).toBe(false)
    expect(filterPinsPrimaryKey(Predicate.literal(true), "id")).toBe(false)
  })
})
