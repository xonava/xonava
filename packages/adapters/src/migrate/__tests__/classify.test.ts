import { describe, expect, it } from "vitest"
import { FRAMEWORK_DOMAINS, FRAMEWORK_TABLE_DOMAINS, LEGACY_CHAINS, migrationsOf, resolveFrameworkDomains } from "../../drizzle-shared/frameworkDomains"
import { PG_FRAMEWORK_MIGRATIONS } from "../../drizzle-pg/schema/frameworkSchema"
import { classifySchema, recordsOf, type ClassifyInput } from "../classify"

// The jobs domain has a second file here, so that an order inside a domain exists.
const shipped = PG_FRAMEWORK_MIGRATIONS.flatMap((id) => (id === "jobs/0001_baseline" ? [id, "jobs/0002_more"] : [id]))
const legacy = LEGACY_CHAINS.postgres
const classify = (input: Partial<Omit<ClassifyInput, "domains">> & { readonly domains?: readonly string[] }) =>
  classifySchema({ shipped, recorded: null, tables: [], tableDomains: FRAMEWORK_TABLE_DOMAINS.postgres, legacy, ...input, domains: resolveFrameworkDomains(input.domains) })
const complete = (...domains: string[]) => recordsOf(migrationsOf(shipped, resolveFrameworkDomains(domains)))
const everything = recordsOf(shipped)

describe("classifySchema", () => {
  it("applies a selection with its dependencies to an empty database", () => {
    expect(classify({ domains: ["jobs"] })).toEqual({ state: "uninitialised", pending: ["base/0001_baseline", "legal-holds/0001_baseline", "jobs/0001_baseline", "jobs/0002_more"], unknown: [], applied: [], adopt: [], canApply: true })
    expect(classify({}).pending).toEqual(shipped)
    expect(classify({ recorded: [] })).toMatchObject({ state: "uninitialised", canApply: true })
  })

  it("is current when every selected domain is recorded, whatever else is missing or extra", () => {
    expect(classify({ domains: ["jobs"], recorded: complete("jobs") })).toMatchObject({ state: "current", pending: [], applied: ["base", "legal-holds", "jobs"], canApply: true })
    expect(classify({ domains: ["base"], recorded: everything })).toMatchObject({ state: "current", applied: [...FRAMEWORK_DOMAINS] })
  })

  it("adds a later domain, a later file of a domain, and continues a domain that stopped in the middle", () => {
    expect(classify({ domains: ["jobs", "cache"], recorded: complete("jobs") })).toMatchObject({ state: "pending", pending: ["cache/0001_baseline"], canApply: true })
    const older = complete("jobs").filter((id) => id !== "jobs/0002_more")
    expect(classify({ domains: ["jobs"], recorded: older })).toMatchObject({ state: "pending", pending: ["jobs/0002_more"], applied: ["base", "legal-holds"] })
    // The domain's name without its file: the tables that exist are the crashed run's own.
    expect(classify({ domains: ["jobs"], recorded: [...complete("legal-holds"), "jobs"], tables: ["jobs"] })).toMatchObject({ state: "pending", pending: ["jobs/0001_baseline", "jobs/0002_more"], canApply: true })
  })

  it("refuses a database that records something this build does not ship", () => {
    const c = classify({ recorded: [...everything, "jobs/0099_new", "future"] })
    expect(c).toMatchObject({ state: "ahead", reason: "SCHEMA_AHEAD", canApply: false, unknown: ["jobs/0099_new", "future"] })
    expect(c.explanation).toContain("jobs/0099_new, future")
  })

  it("refuses records that no run leaves behind", () => {
    const refused = (recorded: readonly string[], text: string) => {
      const c = classify({ recorded })
      expect(c, text).toMatchObject({ state: "inconsistent", reason: "SCHEMA_INCONSISTENT", canApply: false })
      expect(c.explanation).toContain(text)
    }
    refused(everything.filter((id) => id !== "cache"), "cache has recorded migrations but is not recorded itself")
    refused(everything.filter((id) => id !== "jobs/0001_baseline"), "jobs/0001_baseline is not recorded although a later migration is")
    refused(everything.filter((id) => id !== "legal-holds" && id !== "legal-holds/0001_baseline"), "is recorded without a domain it needs")
  })

  it("adopts the exact 0.14 chain, with and without the quota file, and only that", () => {
    const release = classify({ recorded: legacy.release })
    expect(release).toMatchObject({ state: "adoptable", canApply: true, pending: ["jobs/0002_more", "quotas/0001_baseline"] })
    expect(release.adopt).toEqual(PG_FRAMEWORK_MIGRATIONS.filter((id) => id !== "quotas/0001_baseline"))
    const head = classify({ recorded: [...legacy.release, legacy.quotas] })
    expect(head.adopt).toEqual(PG_FRAMEWORK_MIGRATIONS)
    // The old chain created every table, so a selection narrows what is applied, never what is recorded.
    expect(classify({ domains: ["cache"], recorded: legacy.release })).toMatchObject({ state: "adoptable", pending: [], adopt: release.adopt })
    for (const recorded of [legacy.release.slice(0, -1), legacy.release.slice(1), legacy.release.slice(0, 1), [legacy.quotas], [...legacy.release.slice(1), legacy.quotas]]) {
      const c = classify({ recorded })
      expect(c, recorded.join()).toMatchObject({ state: "outdated", reason: "SCHEMA_OUTDATED", canApply: false, adopt: [] })
      expect(c.explanation).toContain("with @xonava/adapters 0.14 first")
    }
    expect(classify({ recorded: [...legacy.release, "0099_own"] })).toMatchObject({ state: "ahead", unknown: ["0099_own"] })
  })

  it("keeps the old records of an adopted database without looking at them again", () => {
    expect(classify({ recorded: [...legacy.release, ...everything] })).toMatchObject({ state: "current", unknown: [], canApply: true })
  })

  it("refuses tables nobody recorded, and names them, but not those of a domain that was not selected", () => {
    const bare = classify({ domains: ["jobs"], tables: ["jobs"] })
    expect(bare).toMatchObject({ state: "unversioned", reason: "SCHEMA_UNVERSIONED", canApply: false })
    expect(bare.explanation).toContain("the tables jobs exist")
    const later = classify({ domains: ["jobs", "cache"], recorded: complete("cache"), tables: ["jobs", "job_progress"] })
    expect(later).toMatchObject({ state: "conflict", reason: "SCHEMA_TABLES_EXIST", canApply: false })
    expect(later.explanation).toContain("the tables jobs, job_progress exist")
    expect(later.explanation).toContain("xonava migrate apply --domains jobs --yes")
    expect(classify({ domains: ["cache"], tables: ["jobs"] })).toMatchObject({ state: "uninitialised", canApply: true })
    expect(classify({ domains: ["cache"], recorded: complete("cache"), tables: ["jobs"] })).toMatchObject({ state: "current" })
  })
})

describe("recordsOf", () => {
  it("lists each domain once, then the ids", () => {
    expect(recordsOf(["base/0001_baseline", "jobs/0001_baseline", "jobs/0002_more"])).toEqual(["base", "jobs", "base/0001_baseline", "jobs/0001_baseline", "jobs/0002_more"])
  })
})
