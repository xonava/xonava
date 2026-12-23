import { ConfigurationError } from "../domain/errors"
import type { DataClassification } from "../domain/dataClassification"
import type { EntityDescriptor } from "../persistence/provider"

/** What erasure does to one personal field: delete the whole row, set null, write a fixed text, or destroy the subject's key. */
export type PersonalFieldAction = "delete" | "null" | "destroy-key" | { readonly fixed: string }

export interface GovernanceSubject {
  /** A name for the kind of person, such as "customer". Holds, erasure and export name it. */
  readonly type: string
  /** The column of this entity that holds the subject's id. */
  readonly field: string
}

export interface BusinessRetention {
  /** A date or datetime field; a row is due `days` days after it. */
  readonly after: string
  readonly days: number
  readonly action: "delete" | "erase"
}

/** Optional declaration on `defineEntity`. See docs/spec/data-governance.md. */
export interface EntityGovernance {
  readonly subject?: GovernanceSubject
  readonly retention?: BusinessRetention
  readonly personalFields?: Readonly<Record<string, PersonalFieldAction>>
}

const NAME = /^[a-z][a-z0-9_-]{0,63}$/i
const KEYS = new Set(["subject", "retention", "personalFields"])
const SENSITIVE: ReadonlySet<DataClassification> = new Set<DataClassification>(["confidential", "restricted"])
export const MAX_RETENTION_DAYS = 36_500

/** Checks a declaration against the entity. Every refusal ends with a `Fix:`. Returns a frozen copy built from known keys. */
export function normalizeGovernance(entity: EntityDescriptor<unknown>, declared: unknown, classifications: Readonly<Record<string, DataClassification | undefined>> = {}): EntityGovernance {
  const fail = (why: string, fix: string): never => { throw new ConfigurationError(`Entity "${entity.name}" has an invalid governance declaration: ${why}. Fix: ${fix}.`) }
  const object = (value: unknown, what: string, keys: ReadonlySet<string>): Record<string, unknown> => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${what} is not an object`, `declare ${what} as an object`)
    const unknown = Object.keys(value as object).find((key) => !keys.has(key))
    if (unknown !== undefined) fail(`${what} has the unknown key "${unknown}"`, `use only ${[...keys].join(", ")}`)
    return value as Record<string, unknown>
  }
  const fields = entity.fields as Readonly<Record<string, { readonly type: string; readonly nullable?: boolean; readonly encrypted?: unknown; readonly classification?: DataClassification }>>
  const primaryKey = (entity.primaryKey ?? "id") as string
  const protectedRoles = new Set<string>([primaryKey, ...[entity.tenantField, entity.versionField, entity.deletedAtField].flatMap((name) => (typeof name === "string" ? [name as string] : []))])
  const fieldOf = (name: unknown, what: string) => {
    if (typeof name !== "string" || !Object.hasOwn(fields, name)) fail(`${what} names no declared field`, `name a field of the entity`)
    return fields[name as string]!
  }
  const raw = object(declared, "governance", KEYS)

  let subject: GovernanceSubject | undefined
  if (raw.subject !== undefined) {
    const given = object(raw.subject, "subject", new Set(["type", "field"]))
    if (typeof given.type !== "string" || !NAME.test(given.type)) fail("subject.type is not a name", "use 1 to 64 letters, digits, dash or underscore")
    fieldOf(given.field, "subject.field")
    if (given.field === entity.tenantField) fail("subject.field is the tenant field", "name the column that holds the person's id")
    subject = Object.freeze({ type: given.type as string, field: given.field as string })
  }

  const personalFields: Record<string, PersonalFieldAction> = {}
  if (raw.personalFields !== undefined) {
    if (subject === undefined) fail("personalFields without a subject", "declare the subject the fields belong to")
    const given = object(raw.personalFields, "personalFields", new Set(Object.keys(fields)))
    for (const [name, action] of Object.entries(given)) {
      const field = fieldOf(name, `personalFields "${name}"`)
      if (protectedRoles.has(name)) fail(`"${name}" is a key, tenant, version or soft-delete field`, "erase other fields, or use the action delete on a data field")
      if (name === subject!.field && action !== "delete") fail(`"${name}" is the subject field`, "keep it, or delete the row")
      if (action === "delete") personalFields[name] = "delete"
      else if (action === "null") {
        if (field.nullable !== true) fail(`"${name}" is not nullable`, "make the field nullable, or use { fixed: text }")
        personalFields[name] = "null"
      } else if (action === "destroy-key") {
        if (field.encrypted === undefined) fail(`"${name}" uses destroy-key and is not encrypted`, "declare encrypted on the field")
        personalFields[name] = "destroy-key"
      } else {
        const fixed = object(action, `personalFields "${name}"`, new Set(["fixed"])).fixed
        if (typeof fixed !== "string" || field.type !== "string") fail(`"${name}" needs a fixed text on a string field`, "use { fixed: text } on a string field")
        personalFields[name] = Object.freeze({ fixed: fixed as string })
      }
    }
  }

  let retention: BusinessRetention | undefined
  if (raw.retention !== undefined) {
    const given = object(raw.retention, "retention", new Set(["after", "days", "action"]))
    const after = fieldOf(given.after, "retention.after")
    if (after.type !== "date" && after.type !== "datetime") fail("retention.after is not a date field", "name a date or datetime field")
    if (!Number.isSafeInteger(given.days) || (given.days as number) < 1 || (given.days as number) > MAX_RETENTION_DAYS) fail(`retention.days must be 1 to ${MAX_RETENTION_DAYS}`, "set a whole number of days")
    if (given.action !== "delete" && given.action !== "erase") fail("retention.action is not delete or erase", "use one of them")
    if (given.action === "erase") {
      const actions = Object.values(personalFields)
      if (actions.length === 0) fail("retention action erase without personalFields", "declare the fields to erase")
      if (actions.some((action) => action === "delete" || action === "destroy-key")) fail("retention action erase works only with null and fixed actions", "use retention action delete, or change the field actions")
    }
    retention = Object.freeze({ after: given.after as string, days: given.days as number, action: given.action as "delete" | "erase" })
  }

  if (subject !== undefined) {
    for (const name of Object.keys(fields)) {
      const classification = classifications[name] ?? fields[name]!.classification
      if (classification === undefined || !SENSITIVE.has(classification) || protectedRoles.has(name) || name === subject.field) continue
      if (!Object.hasOwn(personalFields, name)) fail(`field "${name}" is ${classification} and has no erasure action`, `add personalFields.${name} with "delete", "null", { fixed: text } or "destroy-key"`)
    }
  }
  return Object.freeze({ ...(subject ? { subject } : {}), ...(retention ? { retention } : {}), ...(Object.keys(personalFields).length > 0 ? { personalFields: Object.freeze(personalFields) } : {}) })
}
