import { ConfigurationError, evaluatePredicate, resolveFieldReadOverrides, FIELD_READ_DEFAULT_KEY, type PredicateNode } from "@xonava/core/domain"
import { carryMemberships } from "@xonava/core/entity"
import { encodeDurableFields } from "@xonava/core/persistence"
import { validateJsonSchema, type JsonSchema } from "@xonava/core/serialization"
import type { AbacBundle } from "../server"
import { compileContractSchema, type ContractSchemaLike } from "../openapi/contractSchema"
import type { RouteContract } from "../openapi/routeContract"
import { projectRecordFor } from "./crudHandlers/projectRecord"
import { DEFAULT_READ_MAX_ROWS, recordSchemaAt, WHOLE_ANSWER, type DefinedRead } from "./defineRead"

type Row = Record<string, unknown>
type ObjectSchema = Row & { readonly properties: Readonly<Record<string, JsonSchema>>; readonly required?: readonly string[] }

/** What the caller may see of the returned entity. */
export interface ReturnedEntityAccess {
  readonly bundle: AbacBundle
  readonly scope: PredicateNode
}

const NO_REFS = { resolve: (): undefined => undefined }
const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value)

/** The value with only the properties its schema declares. What is wrong with it otherwise is left for the check that follows. */
function onlyDeclared(schema: ContractSchemaLike, value: unknown): unknown {
  const { node } = schema
  if (node.kind === "array") return Array.isArray(value) ? value.map((item) => onlyDeclared(node.item, item)) : value
  if (!isRow(value)) return value
  if (node.kind === "union") {
    const branch = node.branches.find((candidate) => candidate.node.kind === "object" && validateJsonSchema(compileContractSchema(candidate.node.properties[node.discriminator]!, "read") as JsonSchema, value[node.discriminator], NO_REFS).length === 0)
    return branch === undefined ? value : onlyDeclared(branch, value)
  }
  if (node.kind !== "object") return value
  return Object.fromEntries(Object.entries(node.properties).filter(([name]) => Object.hasOwn(value, name)).map(([name, property]) => [name, onlyDeclared(property, value[name])]))
}

/**
 * Turns what `load` returned into the answer, in this order: the row limit, the field rules of the returned entity, then the
 * contract's output. Whatever does not fit is an error, so a mistake in `load` never becomes a leak or a wrong answer.
 */
export function compileReadAnswer(read: DefinedRead<any>): (loaded: unknown, access: ReturnedEntityAccess | undefined) => { readonly answer: unknown; readonly records: number } {
  const contract = read.contract as RouteContract
  const { returns, maxRows = DEFAULT_READ_MAX_ROWS } = read
  const where = `Read "${contract.operationId}"`
  const outputSchema = compileContractSchema(contract.output, contract.operationId, "output") as JsonSchema
  const at = returns === "plain" ? undefined : returns.at
  const recordSchema = at === undefined ? undefined : compileContractSchema(recordSchemaAt(contract.output, at)!, contract.operationId, "output") as ObjectSchema

  const assertBounded = (value: unknown): void => {
    if (Array.isArray(value)) {
      if (value.length > maxRows) throw new ConfigurationError(`${where} loaded a list of ${value.length} items, more than its limit of ${maxRows}, and a shortened list would look complete. Fix: ask the database for a page, or raise maxRows.`)
      value.forEach(assertBounded)
    } else if (isRow(value)) Object.values(value).forEach(assertBounded)
  }
  const assertMatches = (schema: JsonSchema, value: unknown, path: string): void => {
    // Only the places are named: the values may be what a field rule is there to hide.
    const problems = validateJsonSchema(schema, value, NO_REFS, path)
    if (problems.length > 0) throw new ConfigurationError(`${where} loaded an answer that does not match its contract at ${[...new Set(problems.map((problem) => problem.slice(0, problem.indexOf(": "))))].slice(0, 5).join(", ")}, so callers would get something the API document does not describe. Fix: return what the output declares, or correct the output.`)
  }

  /** One record as the caller may see it, and the fields the rules took away or masked. */
  const visible = (loaded: unknown, access: ReturnedEntityAccess): { readonly record: Row; readonly hidden: ReadonlySet<string> } => {
    const { entity, moduleKey } = (returns as Exclude<typeof returns, "plain">).entity
    if (!isRow(loaded)) throw new ConfigurationError(`${where} returns "${entity.name}", but load gave something that is not a record there. Fix: return the rows of the repository.`)
    // The rules are decided on stored values, so a row must be whole: a missing column could make a rule miss.
    const missing = Object.keys(entity.fields).find((field) => !Object.hasOwn(loaded, field))
    if (missing !== undefined) throw new ConfigurationError(`${where}: load gave a "${entity.name}" record without its field "${missing}", so its field rules could not be decided. Fix: return the whole row; the contract's output already limits what is sent.`)
    const stored = carryMemberships(loaded, encodeDurableFields(entity, loaded, "stored"))
    if (!evaluatePredicate(stored, access.scope)) throw new ConfigurationError(`${where}: load gave a "${entity.name}" record that this caller may not read. Fix: add readScope to the filter: Predicate.and(readScope, yourFilter).`)
    const overrides = resolveFieldReadOverrides({ policies: access.bundle.policies, moduleKey, record: stored })
    const hidden = Object.keys(entity.fields).filter((field) => (Object.hasOwn(overrides, field) ? overrides[field] : overrides[FIELD_READ_DEFAULT_KEY] ?? "allow") !== "allow")
    return { record: projectRecordFor({ entity, moduleKey, record: stored, bundle: access.bundle }), hidden: new Set(hidden) }
  }

  return (loaded, access) => {
    assertBounded(loaded)
    if (loaded === undefined) throw new ConfigurationError(`${where}: load returned nothing. Fix: return the answer, or throw NotFoundError when there is none.`)
    const hiddenOf: ReadonlySet<string>[] = []
    let ruled: unknown = loaded
    if (at !== undefined) {
      if (access === undefined) throw new ConfigurationError(`${where} has no permissions for the entity it returns, so its field rules could not be applied. Fix: build the handler with createFrameworkReadHandler().`)
      const apply = (value: unknown): unknown => {
        const { record, hidden } = visible(value, access)
        hiddenOf.push(hidden)
        return record
      }
      const place = (value: unknown): unknown => Array.isArray(value) ? value.map(apply) : value === null || value === undefined ? value : apply(value)
      ruled = at === WHOLE_ANSWER ? place(loaded) : isRow(loaded) ? { ...loaded, [at]: place(loaded[at]) } : loaded
    }
    // As it is sent: a date is its text, an undefined property is absent.
    const answer = onlyDeclared(contract.output, JSON.parse(JSON.stringify(ruled)))
    if (at === undefined) {
      assertMatches(outputSchema, answer, "$")
      return { answer, records: Array.isArray(answer) ? answer.length : 1 }
    }
    // A field the rules hid may be absent or masked whatever the output says about it, as on the entity's own routes. Every other
    // field is held to the contract.
    const seen = at === WHOLE_ANSWER ? answer : (answer as Row)[at]
    const path = at === WHOLE_ANSWER ? "$" : `$.${at}`
    const checkable = (record: Row, hidden: ReadonlySet<string>): Row => {
      const { properties } = recordSchema!
      // A hidden field takes a value the schema accepts only when it is left out, so the check runs on what is not hidden.
      return Object.fromEntries(Object.entries(record).filter(([name]) => Object.hasOwn(properties, name) && !hidden.has(name)))
    }
    const records = Array.isArray(seen) ? seen as Row[] : isRow(seen) ? [seen] : []
    records.forEach((record, index) => {
      const hidden = hiddenOf[index]!
      const { required = [], ...rest } = recordSchema!
      assertMatches({ ...rest, required: required.filter((name) => !hidden.has(name)) } as JsonSchema, checkable(record, hidden), Array.isArray(seen) ? `${path}[${index}]` : path)
    })
    assertMatches(withoutRecords(outputSchema as Row, at, Array.isArray(seen)), answer, "$")
    return { answer, records: records.length }
  }
}

/** The output schema that takes any object where the records are: those were checked one by one. */
function withoutRecords(schema: Row, at: string, list: boolean): JsonSchema {
  const relax = (target: Row): Row => list ? { ...target, items: { type: "object" } } : { type: target.type }
  if (at === WHOLE_ANSWER) return relax(schema) as JsonSchema
  const properties = schema.properties as Record<string, Row>
  return { ...schema, properties: { ...properties, [at]: relax(properties[at]!) } } as JsonSchema
}
