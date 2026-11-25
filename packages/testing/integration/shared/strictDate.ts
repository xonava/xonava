import { describe, expect, it } from "vitest"
import { bindAbacSecurityDigest, enforceAbacWrite, ForbiddenError, Predicate, ValidationError } from "@xonava/core/domain"
import type { NormalizedAbacPolicy, VerifiedAbacPolicyBundle } from "@xonava/core/domain"

/** A process zone west of UTC, where a driver serializes a UTC-midnight `Date` onto the previous calendar day. */
export const STRICT_DATE_TZ = "America/New_York"

const MODULE = "strict.dates.it"

function policy(id: string, effect: "allow" | "deny", priority: number, when?: ReturnType<typeof Predicate.eq>): NormalizedAbacPolicy {
  return {
    source: { policyId: id, scopeType: "tenant_default" },
    moduleKey: MODULE,
    effect,
    priority,
    payload: {
      actions: ["create", "update"],
      capabilities: [],
      conditions: { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } },
    },
    compiledConditions: when ?? Predicate.alwaysTrue(),
  }
}

/** `undefined` leaves `strictDate` unset (the default, strict); `false` is the lenient opt-out. */
export function strictDateBundle(strictDate: boolean | undefined): Promise<VerifiedAbacPolicyBundle> {
  return bindAbacSecurityDigest({
    mode: "tenant", moduleKey: MODULE, context: { tenantId: "t1" }, defaultEffect: "deny",
    policies: [policy("deny-new-year", "deny", 10, Predicate.eq("dueOn", "2024-01-01")), policy("allow", "allow", 1)],
    fieldCatalog: { dueOn: { key: "dueOn", type: "date", operators: [], ...(strictDate === undefined ? {} : { strictDate }) } },
  })
}

export interface StrictDateStore {
  /** Writes `value` to a `date` column with the real driver and returns the stored calendar date as YYYY-MM-DD. */
  store(value: unknown): Promise<string>
  /** Number of rows persisted so far. */
  count(): Promise<number>
}

/** The gate every write passes through: enforcement first, persistence only if it did not throw. */
async function guardedWrite(bundle: VerifiedAbacPolicyBundle, store: StrictDateStore, value: unknown): Promise<string> {
  enforceAbacWrite({ bundle, action: "create", record: { dueOn: value }, changedFields: ["dueOn"] })
  return store.store(value)
}

export function defineStrictDateSuite(name: string, store: () => StrictDateStore, options: { readonly dateShiftsInLocalZone: boolean }): void {
  describe(`${name} strict date fields (TZ=${process.env.TZ ?? "unset"})`, () => {
    it("persists a strict YYYY-MM-DD string as exactly that calendar date", async () => {
      const bundle = await strictDateBundle(true)
      expect(await guardedWrite(bundle, store(), "2024-01-02")).toBe("2024-01-02")
      expect(await guardedWrite(bundle, store(), "2024-02-29")).toBe("2024-02-29")
    })

    it("is strict by default (strictDate unset): a UTC-midnight Date is rejected and nothing is persisted", async () => {
      const bundle = await strictDateBundle(undefined)
      const s = store()
      const before = await s.count()
      await expect(guardedWrite(bundle, s, new Date("2024-01-02T00:00:00.000Z"))).rejects.toBeInstanceOf(ValidationError)
      expect(await s.count()).toBe(before)
    })

    it("rejects a UTC-midnight Date before authorization and persists nothing", async () => {
      const bundle = await strictDateBundle(true)
      const s = store()
      const before = await s.count()
      await expect(guardedWrite(bundle, s, new Date("2024-01-02T00:00:00.000Z"))).rejects.toBeInstanceOf(ValidationError)
      await expect(guardedWrite(bundle, s, new Date("2024-01-01T10:00:00.000Z"))).rejects.toBeInstanceOf(ValidationError)
      expect(await s.count()).toBe(before)
    })

    it("still enforces the date-equality deny on the string form", async () => {
      const bundle = await strictDateBundle(true)
      const s = store()
      const before = await s.count()
      await expect(guardedWrite(bundle, s, "2024-01-01")).rejects.toBeInstanceOf(ForbiddenError)
      expect(await s.count()).toBe(before)
    })

    if (options.dateShiftsInLocalZone) {
      it("explains why Dates are refused: with strictDate: false the driver shifts a UTC-midnight Date onto the previous day", async () => {
        // authorization evaluates 2024-01-02 (UTC midnight) and allows it; storage writes the local calendar day
        const bundle = await strictDateBundle(false)
        expect(await guardedWrite(bundle, store(), new Date("2024-01-02T00:00:00.000Z"))).toBe("2024-01-01")
      })
    }
  })
}
