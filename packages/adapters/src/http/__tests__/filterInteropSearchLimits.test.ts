import { describe, expect, it } from "vitest"
import { Predicate, ValidationError } from "@xonava/core/domain"
import { filtersToPredicate, searchTextOf } from "../filterInterop"

const search = (text: string) => JSON.stringify({ search: text })

describe("search limits", () => {
  it("refuses a term shorter than two characters by default, counting code points", () => {
    expect(() => filtersToPredicate(search("a"), ["name"])).toThrow(ValidationError)
    expect(() => filtersToPredicate(search("😀"), ["name"])).toThrow("at least 2 characters")
    expect(filtersToPredicate(search("😀😀"), ["name"])).toEqual(Predicate.startsWith("name", "😀😀"))
    expect(filtersToPredicate(search("ab"), ["name"])).toEqual(Predicate.startsWith("name", "ab"))
  })

  it("lets the entity raise or lower the minimum", () => {
    expect(() => filtersToPredicate(search("ab"), ["name"], undefined, undefined, { minSearchChars: 3 })).toThrow("at least 3 characters")
    expect(filtersToPredicate(search("a"), ["name"], undefined, undefined, { minSearchChars: 1 })).toEqual(Predicate.startsWith("name", "a"))
  })

  it("caps the search fan-out at three columns unless raised, and does not cap a full-text index", () => {
    const four = ["a", "b", "c", "d"]
    expect(() => filtersToPredicate(search("ab"), four)).toThrow("Search fanout exceeds the maximum of 3 columns")
    expect(filtersToPredicate(search("ab"), four, undefined, undefined, { maxSearchableColumns: 4 })).toMatchObject({ kind: "or" })
    expect(searchTextOf(search("ab"), four, {}, { kind: "fullText", portKey: "p" })).toBe("ab")
  })

  it("answers the search text only when the request searches", () => {
    expect(searchTextOf("", ["a"])).toBeUndefined()
    expect(searchTextOf(JSON.stringify({ conditions: [] }), ["a"])).toBeUndefined()
    expect(searchTextOf(search("ab"), [])).toBeUndefined()
  })

  it("turns the keys a full-text provider matched into a key list, and nothing into a false predicate", () => {
    const strategy = { kind: "fullText", portKey: "p" } as const
    expect(filtersToPredicate(search("ab"), ["name"], undefined, undefined, {}, strategy, { idField: "id", ids: ["1", "2"] })).toEqual(Predicate.in("id", ["1", "2"]))
    expect(filtersToPredicate(search("ab"), ["name"], undefined, undefined, {}, strategy, { idField: "id", ids: [] })).toEqual(Predicate.alwaysFalse())
  })
})
