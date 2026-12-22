import { describe, expect, it } from "vitest"
import type { PersistenceProvider } from "@xonava/core/persistence"
import {
  deniedQueries, docDescriptor, listPaths, personDescriptor, pushdownApp, recordFindMany, scenarios, seedDocs, seedPeople,
  type HookMode, type Scenario,
} from "../../../adapters/src/http/__tests__/abacProjectionFixture.js"

export { docDescriptor, personDescriptor, seedDocs, seedPeople }

export interface AbacPushdownDriver {
  /** A provider whose registry maps pd_doc and pd_person to tables holding the fixture's seed. */
  provider(): PersistenceProvider
  /** The SQL text of every statement the provider's database ran since the last call (drained). */
  drainSql(): string[]
  /** The column names of the table of pd_doc, as the database spells them. */
  readonly columns: Readonly<Record<string, string>>
}

const answer = async (response: Response) => ({ status: response.status, body: await response.text() })

/** The columns named by the select list of the statements that read pd_doc rows (a count, and the bounded `select 1 ... limit` probe, are not). */
function selectedColumns(statements: readonly string[], table: string): string[][] {
  const lists: string[][] = []
  for (const statement of statements) {
    const match = /^\s*select\s+(.+?)\s+from\s+(.+)$/is.exec(statement)
    if (!match || !match[2]!.replace(/["`]/g, "").includes(table) || /count\(/i.test(match[1]!) || match[1]!.trim() === "1") continue
    lists.push(match[1]!.split(",").map((part) => part.trim().replace(/^.*\./, "").replace(/["`]/g, "").replace(/\s+as\s+.*$/i, "")))
  }
  return lists
}

/**
 * Projection pushdown on a real database: the parity matrix of the handler tests (every scenario, field set, sort and page) answered
 * by pg / mysql / d1, the SQL the adapter runs, cursor routes and a representation hook.
 */
export function defineAbacPushdownSuite(label: string, driver: AbacPushdownDriver): void {
  const build = (scenario: Scenario | undefined, mode: "pushdown" | "full" | undefined, extra: { cursor?: boolean; hook?: HookMode; grants?: boolean } = {}) => {
    const recorded = recordFindMany(driver.provider())
    const built = pushdownApp({ provider: () => recorded.persistence, scenario, abacProjection: mode, ...(extra.cursor ? { cursor: true } : {}), ...(extra.hook ? { hook: extra.hook } : {}), ...(extra.grants === false ? { grants: false } : {}) })
    return { ...built, calls: recorded.calls, list: (path: string) => built.docHandlers.list(built.get(path)) }
  }
  const docColumns = (name: string) => driver.columns[name] ?? name

  describe(`${label}: ABAC list projection pushdown`, () => {
    // A condition on a name that is not a column cannot be compiled into the row scope of a real database, so the unresolved-dependency
    // scenario is proved on the in-memory store (handler tests); here an undeclared representation hook is the unresolved case.
    for (const scenario of scenarios.filter((candidate) => !candidate.full)) {
      it(`answers byte for byte like a full read: ${scenario.name}`, async () => {
        const full = build(scenario, "full")
        const pushed = build(scenario, "pushdown")
        // 0.10 makes pushdown the default: an entity that declares nothing must answer the whole matrix like the 0.9 full read.
        const byDefault = build(scenario, undefined)
        let compared = 0
        for (const path of [...listPaths(), "/docs?pageSize=5&include=author&fields=id,authorId,title", "/docs?pageSize=5&include=author", "/docs?pageSize=5&include=author&fields=id,title"]) {
          const expected = await answer(await full.list(path))
          const actual = await answer(await pushed.list(path))
          expect(actual, path).toEqual(expected)
          expect(await answer(await byDefault.list(path)), `default: ${path}`).toEqual(expected)
          compared += 1
        }
        expect(compared).toBeGreaterThan(80)
        // Refusals of hidden fields are the same with and without pushdown.
        for (const query of deniedQueries) expect(await answer(await pushed.list(`/docs?${query}`)), query).toEqual(await answer(await full.list(`/docs?${query}`)))
        const open = build(scenario, "pushdown", { grants: false })
        const closed = build(scenario, "full", { grants: false })
        for (const query of ["fields=secret", "fields=title,secret", "sorting=" + encodeURIComponent(JSON.stringify([{ id: "secret", desc: false }]))]) {
          expect(await answer(await open.list(`/docs?pageSize=5&${query}`)), query).toEqual(await answer(await closed.list(`/docs?pageSize=5&${query}`)))
        }
      })
    }

    it("runs a select of only the needed columns when pushdown applies, and of every column when it does not", async () => {
      const masked = scenarios.find((scenario) => scenario.name === "mask depends on a non-requested column")!
      driver.drainSql()
      const narrow = build(masked, "pushdown")
      expect((await narrow.list("/docs?pageSize=5&fields=id,title")).status).toBe(200)
      const narrowLists = selectedColumns(driver.drainSql(), "pd_doc")
      expect(narrowLists).toHaveLength(1)
      expect([...narrowLists[0]!].sort()).toEqual(["classification", "id", "title", "version"].map(docColumns).concat(docColumns("tenantId")).sort())
      for (const wide of ["body", "secret"]) expect(narrowLists[0]).not.toContain(docColumns(wide))

      const open = build(masked, "pushdown", { hook: "undeclared" })
      expect((await open.list("/docs?pageSize=5&fields=id,title")).status).toBe(200)
      const everything = selectedColumns(driver.drainSql(), "pd_doc")
      expect(everything).toHaveLength(1)
      expect(everything[0]).toContain(docColumns("body"))

      // The default (option absent) is pushdown: the same select as the explicit option. "full" restores the 0.9 read of every column.
      const unset = build(masked, undefined)
      expect((await unset.list("/docs?pageSize=5&fields=id,title")).status).toBe(200)
      const byDefault = selectedColumns(driver.drainSql(), "pd_doc")
      expect([...byDefault[0]!].sort()).toEqual([...narrowLists[0]!].sort())
      const full = build(masked, "full")
      expect((await full.list("/docs?pageSize=5&fields=id,title")).status).toBe(200)
      const everyColumn = selectedColumns(driver.drainSql(), "pd_doc")
      expect(everyColumn[0]).toContain(docColumns("body"))
      expect(everyColumn[0]).toContain(docColumns("secret"))
    })

    it("hands the repository the narrowed field list, and the full row when a dependency is unresolved (a hook that declares no reads)", async () => {
      const masked = scenarios.find((scenario) => scenario.name === "mask depends on a non-requested column")!
      const narrow = build(masked, "pushdown")
      await narrow.list("/docs?pageSize=5&fields=id,secret")
      expect(narrow.calls.find((call) => call.entity === "pd_doc")!.projection).toEqual(expect.arrayContaining(["id", "secret", "classification", "version"]))
      expect(narrow.calls.find((call) => call.entity === "pd_doc")!.projection).not.toContain("body")
      const unresolved = build(masked, "pushdown", { hook: "undeclared" })
      await unresolved.list("/docs?pageSize=5&fields=id,secret")
      expect(unresolved.calls.find((call) => call.entity === "pd_doc")!.projection).toBeUndefined()
    })

    it("pages a cursor route like a full read, keeps the sort fields in the read set and refuses page and pageSize", async () => {
      const scenario = scenarios.find((candidate) => candidate.name === "mask depends on a non-requested column")!
      const full = build(scenario, "full", { cursor: true })
      const pushed = build(scenario, "pushdown", { cursor: true })
      const sorting = encodeURIComponent(JSON.stringify([{ id: "ranking", desc: false }, { id: "id", desc: false }]))
      let cursor: string | undefined
      for (let page = 0; page < 4; page += 1) {
        const query = `/docs?limit=4&fields=title,secret&sorting=${sorting}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`
        const expected = await answer(await full.list(query))
        const actual = await answer(await pushed.list(query))
        expect(actual).toEqual(expected)
        expect(pushed.calls.at(-1)!.projection).toEqual(expect.arrayContaining(["ranking", "id", "title", "secret", "classification"]))
        cursor = (JSON.parse(actual.body) as { pageInfo?: { endCursor?: string } }).pageInfo?.endCursor
      }
      for (const query of ["page=1", "pageSize=3"]) expect((await pushed.list(`/docs?fields=title&${query}`)).status, query).toBe(400)
    })

    it("answers a projectResult hook that declares its reads like a full read, and one that does not by reading everything", async () => {
      const scenario = scenarios.find((candidate) => candidate.name === "allow mask on an UNKNOWN (NULL) condition")!
      const path = "/docs?pageSize=14&fields=id,title"
      const baseline = build(scenario, "full", { hook: "declared" })
      const expected = await answer(await baseline.list(path))
      const declared = build(scenario, "pushdown", { hook: "declared" })
      expect(await answer(await declared.list(path))).toEqual(expected)
      expect(declared.calls.find((call) => call.entity === "pd_doc")!.projection).toEqual(expect.arrayContaining(["body", "owner", "title", "id"]))
      const undeclared = build(scenario, "pushdown", { hook: "undeclared" })
      expect(await answer(await undeclared.list(path))).toEqual(expected)
      expect(undeclared.calls.find((call) => call.entity === "pd_doc")!.projection).toBeUndefined()
    })
  })
}
