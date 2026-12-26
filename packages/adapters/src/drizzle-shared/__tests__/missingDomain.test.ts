import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { explainMissingDomain, missingDomainError } from "../missingDomain"

const driver = (message: string, more: object = {}) => Object.assign(new Error(message), more)
const postgres = (table: string) => driver(`relation "${table}" does not exist`, { code: "42P01" })

describe("missingDomainError", () => {
  it("names the domain and the command that adds it, in each database's own wording", () => {
    const cases = [
      ["postgres", postgres("jobs"), "jobs", "jobs"], ["postgres", postgres("app.audit_records"), "audit_records", "audit"],
      ["mysql", driver("Table 'app.schedules' doesn't exist", { errno: 1146 }), "schedules", "schedules"], ["mysql", driver("Table 'app.quota_windows' doesn't exist", { code: "ER_NO_SUCH_TABLE" }), "quota_windows", "quotas"],
      ["d1", driver("D1_ERROR: no such table: main.outbox_events: SQLITE_ERROR"), "outbox_events", "events"], ["d1", driver("no such table: framework_quota_windows"), "framework_quota_windows", "quotas"],
    ] as const
    for (const [database, error, table, domain] of cases) {
      const found = missingDomainError(error, database)
      expect(found, error.message).toBeInstanceOf(ConfigurationError)
      expect(found!.message).toBe(`The table ${table} does not exist: the domain ${domain} was not applied to this database. Fix: run \`xonava migrate apply --domains ${domain} --yes\`.`)
    }
  })

  it("finds the driver's failure behind wrappers, up to a bound", () => {
    let error: Error = postgres("jobs")
    for (let i = 0; i < 5; i++) error = driver("Failed query", { cause: error })
    expect(missingDomainError(error, "postgres")).toBeInstanceOf(ConfigurationError)
    expect(missingDomainError(driver("Failed query", { cause: error }), "postgres")).toBeUndefined()
  })

  it("leaves every other failure alone", () => {
    for (const error of [
      postgres("orders"), postgres("workflow_messages_of_mine"), driver('relation "jobs" does not exist'), driver('relation "jobs" does not exist', { code: "23505" }),
      driver('column "x" does not exist', { code: "42P01" }), driver("x", { code: "42P01", cause: "text" }), "text", null, undefined, { message: 7, code: "42P01" },
    ]) expect(missingDomainError(error, "postgres")).toBeUndefined()
    expect(missingDomainError(postgres("jobs"), "mysql")).toBeUndefined()
    expect(missingDomainError(driver("Table 'app.orders' doesn't exist", { errno: 1146 }), "mysql")).toBeUndefined()
  })
})

describe("explainMissingDomain", () => {
  const missing = postgres("jobs")
  it("explains in the methods of a class, and passes results, other failures, getters and arguments through", async () => {
    class Store {
      static { explainMissingDomain(this.prototype, "postgres") }
      constructor(readonly name: string) {}
      get label() { return `label ${this.name}` }
      plain() { return this.name }
      async load(value: number) { return `${this.name}${value}` }
      async fail(error: Error) { throw error }
      throwsAtOnce() { throw missing }
    }
    const store = new Store("s")
    expect(store.constructor).toBe(Store)
    expect(store.label).toBe("label s")
    expect(store.plain()).toBe("s")
    expect(await store.load(3)).toBe("s3")
    await expect(store.fail(missing)).rejects.toThrow("the domain jobs was not applied")
    const other = new Error("connection reset")
    await expect(store.fail(other)).rejects.toBe(other)
    expect(() => store.throwsAtOnce()).toThrow(missing)
  })

  it("copies a frozen store, and changes an open object or an instance in place", async () => {
    const frozen = Object.freeze({ size: 2, load: async () => { throw missing } })
    const copy = explainMissingDomain(frozen, "postgres")
    expect(copy).not.toBe(frozen)
    expect(Object.isFrozen(copy)).toBe(true)
    expect(copy.size).toBe(2)
    await expect(copy.load()).rejects.toBeInstanceOf(ConfigurationError)
    await expect(frozen.load()).rejects.toBe(missing)
    const open = { load: async () => { throw missing } }
    expect(explainMissingDomain(open, "postgres")).toBe(open)
    await expect(open.load()).rejects.toBeInstanceOf(ConfigurationError)
    class Plain { readonly own = 1; async load() { return Promise.reject(missing) } }
    const instance = explainMissingDomain(new Plain(), "postgres")
    expect(instance).toBeInstanceOf(Plain)
    await expect(instance.load()).rejects.toBeInstanceOf(ConfigurationError)
    await expect(new Plain().load()).rejects.toBe(missing)
  })
})
