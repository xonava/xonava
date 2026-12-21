import { describe, expect, it } from "vitest"
import type { SearchPort, SearchRequest } from "@xonava/core/query"

export interface FullTextSuiteOptions {
  /** Binds a port over the seeded `docs` table with the given tenant field (or none). */
  port: (tenantField: string | undefined) => SearchPort
}

/** The rows every database seeds: docs(id, tenant_id, title, body). */
export const FULL_TEXT_ROWS: ReadonlyArray<readonly [string, string, string, string]> = [
  ["d1", "t1", "alpha launch", "first quarter notes"],
  ["d2", "t1", "release plan", "alpha alpha beta rollout"],
  ["d3", "t2", "alpha other tenant", "must never cross tenants"],
  ["d4", "t1", "gamma", "unrelated words"],
]

const request = (over: Partial<SearchRequest> = {}): SearchRequest => ({ scope: { kind: "tenant", tenantId: "t1" }, text: "alpha", fields: ["title", "body"], limit: 10, consistency: "strong", ...over })

export function defineFullTextSearchSuite(label: string, options: FullTextSuiteOptions): void {
  describe(`${label} full-text SearchPort`, () => {
    it("finds the rows of the caller's tenant by the index, best match first", async () => {
      const result = await options.port("tenantId").search(request())
      expect(result.hits.map((hit) => hit.id).sort()).toEqual(["d1", "d2"])
      const scores = result.hits.map((hit) => hit.score)
      expect(scores).toEqual([...scores].sort((a, b) => b - a))
      expect(result.hits.every((hit) => Number.isFinite(hit.score))).toBe(true)
    })

    it("never returns another tenant's row", async () => {
      const other = await options.port("tenantId").search(request({ scope: { kind: "tenant", tenantId: "t2" } }))
      expect(other.hits.map((hit) => hit.id)).toEqual(["d3"])
      const none = await options.port("tenantId").search(request({ scope: { kind: "tenant", tenantId: "t3" } }))
      expect(none.hits).toEqual([])
    })

    it("refuses a non-tenant scope on a tenant-scoped port", async () => {
      await expect(options.port("tenantId").search(request({ scope: { kind: "platform", platformKey: "p" } }))).rejects.toThrow("tenant-scoped")
    })

    it("treats operators and quotes in the text as plain text, matching nothing rather than failing or widening", async () => {
      for (const text of ['alpha" OR "beta', "alpha) OR (", "'; DROP TABLE docs; --", "title:alpha NOT beta", "*"]) {
        const result = await options.port("tenantId").search(request({ text }))
        expect(result.hits.every((hit) => ["d1", "d2"].includes(hit.id))).toBe(true)
      }
    })

    it("honours the hit limit and returns nothing for text that matches nothing", async () => {
      expect((await options.port("tenantId").search(request({ limit: 1 }))).hits).toHaveLength(1)
      expect((await options.port("tenantId").search(request({ text: "zzzzzz" }))).hits).toEqual([])
    })

    it("refuses to search a different field set than the index covers", async () => {
      await expect(options.port("tenantId").search(request({ fields: ["title"] }))).rejects.toThrow("can search only all of them")
    })
  })
}
