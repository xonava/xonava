import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import type { LegalHoldStore } from "@xonava/core/governance"
import { createDrizzleLegalHoldStore, type HoldSession } from "../drizzle-shared/legalHoldStore"
import { getAffectedRows } from "./d1Utils"

/** Legal holds on D1, where statements run one after another: a hold is before a delete or after it. */
export function createDrizzleD1LegalHoldStore(db: unknown, table: unknown): LegalHoldStore {
  return explainMissingDomain(createDrizzleLegalHoldStore(db, table, { exclusive: (work) => work(db as HoldSession), affectedRows: getAffectedRows }), "d1")
}
