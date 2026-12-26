import { ConfigurationError } from "@xonava/core/domain"
import { validateJsonSchema, type JsonSchema } from "@xonava/core/serialization"
import { compileContractSchema, isContentNode, type ContractSchemaLike } from "../openapi/contractSchema"
import type { RouteContract } from "../openapi/routeContract"

type Row = Record<string, unknown>
const NO_REFS = { resolve: (): undefined => undefined }
const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value)

/** The value with only the properties its schema declares. What is wrong with it otherwise is left for the check that follows. */
function onlyDeclared(schema: ContractSchemaLike, value: unknown): unknown {
  const { node } = schema
  if (node.kind === "array") return Array.isArray(value) ? value.map((item) => onlyDeclared(node.item, item)) : value
  if (!isRow(value)) return value
  if (node.kind === "union") {
    const branch = node.branches.find((candidate) => candidate.node.kind === "object" && validateJsonSchema(compileContractSchema(candidate.node.properties[node.discriminator]!, "answer") as JsonSchema, value[node.discriminator], NO_REFS).length === 0)
    return branch === undefined ? value : onlyDeclared(branch, value)
  }
  if (node.kind !== "object") return value
  return Object.fromEntries(Object.entries(node.properties).filter(([name]) => Object.hasOwn(value, name)).map(([name, property]) => [name, onlyDeclared(property, value[name])]))
}

/** The answer as it is sent: a date is its text, an undefined property is absent, and nothing the output does not declare is there. */
export function declaredJson(output: ContractSchemaLike, value: unknown): unknown {
  return onlyDeclared(output, JSON.parse(JSON.stringify(value ?? null)))
}

/** Refuses an answer that is not what its contract says. Only the places are named: the values may be what a field rule hides. */
export function assertAnswerMatches(where: string, schema: JsonSchema, value: unknown, path = "$"): void {
  const problems = validateJsonSchema(schema, value, NO_REFS, path)
  if (problems.length > 0) throw new ConfigurationError(`${where} gave an answer that does not match its contract at ${[...new Set(problems.map((problem) => problem.slice(0, problem.indexOf(": "))))].slice(0, 5).join(", ")}, so callers would get something the API document does not describe. Fix: return what the output declares, or correct the output.`)
}

/** Turns a result into the JSON its contract declares, or refuses it. */
export function compileDeclaredAnswer(where: string, contract: RouteContract): (result: unknown) => unknown {
  if (isContentNode(contract.output.node)) return () => undefined
  const schema = compileContractSchema(contract.output, contract.operationId, "output") as JsonSchema
  return (result) => {
    const answer = declaredJson(contract.output, result)
    assertAnswerMatches(where, schema, answer)
    return answer
  }
}
