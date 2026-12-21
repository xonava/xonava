import { readonlySet } from "../kernel/readonlyCollections"
import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity"
import { ConfigurationError } from "../domain/errors"
import { encodeExecutionScopeId } from "../domain/executionScope"
import { assertQueryBudget } from "../query/queryBudget"
import type { CompiledMultiSourceReadPlan } from "./types"

export const MAX_READ_MODEL_SOURCES = 32
export const MAX_READ_MODEL_JOINS = MAX_READ_MODEL_SOURCES - 1
export const MAX_READ_MODEL_SOURCE_ROWS = 100_000
export const MAX_READ_MODEL_OUTPUT_ROWS = 100_000
export const MAX_READ_MODEL_INDEXED_ROWS = 250_000

/** Plans `defineReadModel` already validated and froze. A frozen plan cannot change, so it is not validated again. */
const definedPlans=new WeakSet<object>()

export function defineReadModel(input:CompiledMultiSourceReadPlan):CompiledMultiSourceReadPlan {
  if(definedPlans.has(input)) return input
  const defined=validateAndFreezePlan(input)
  definedPlans.add(defined)
  return defined
}

function validateAndFreezePlan(input:CompiledMultiSourceReadPlan):CompiledMultiSourceReadPlan {
  if(typeof input.key !== "string" || !input.key.trim()||!Number.isSafeInteger(input.version)||input.version<1) throw new ConfigurationError("Read model key and positive version are required")
  if(input.sources.length>MAX_READ_MODEL_SOURCES) throw new ConfigurationError(`Read model refused: it has more sources than the hard limit of ${MAX_READ_MODEL_SOURCES}. Fix: split it into smaller read models.`)
  if(input.joins.length>MAX_READ_MODEL_JOINS) throw new ConfigurationError(`Read model refused: it has more joins than the hard limit of ${MAX_READ_MODEL_JOINS}. Fix: split it into smaller read models.`)
  if(input.sources.length<1||new Set(input.sources.map(source=>source.sourceKey)).size!==input.sources.length) throw new ConfigurationError("Read model sources must be non-empty and uniquely keyed")
  for(const source of input.sources){ if(!source.datasourceKey.trim()||source.authority.scopeId!==encodeExecutionScopeId(source.authority.scope)) throw new ConfigurationError(`Read model source "${source.sourceKey}" is refused: its envelope is malformed. Fix: declare the source with a key, consistency, readable fields and executor settings.`) }
  if (!["fail-whole-read", "allow-partial-with-explicit-metadata"].includes(input.partialFailurePolicy)) throw new ConfigurationError("Read model refused: its partial source failure policy is not recognised. Fix: use the policies the framework documents (for example fail or partial).")
  if (!["eventual", "bounded-staleness", "application-defined-snapshot"].includes(input.consistency.kind)) throw new ConfigurationError("Read model refused: its multi-source consistency is not recognised. Fix: use eventual, bounded-staleness or application-defined-snapshot.")
  for (const source of input.sources) {
    if (typeof source.sourceKey !== "string" || !source.sourceKey.trim() || !["strong", "session", "eventual"].includes(source.consistency)) throw new ConfigurationError("Read model refused: a source has no key or an unknown consistency. Fix: give each source a unique key and a known consistency class.")
    if (source.maxStalenessMs !== undefined && (!Number.isSafeInteger(source.maxStalenessMs) || source.maxStalenessMs < 0)) throw new ConfigurationError("Read model refused: a source bounded-staleness proof is malformed. Fix: declare a non-negative integer maxStalenessMs the source can prove.")
  }
  const connected = new Set([input.sources[0]!.sourceKey])
  for (const join of input.joins) {
    if (!["inner", "left"].includes(join.type) || !["one-to-one", "one-to-many", "many-to-one"].includes(join.cardinality)) throw new ConfigurationError("Read model refused: a join has an unknown type or cardinality. Fix: use a join type and cardinality the framework documents.")
    if (!connected.has(join.leftSourceKey) || connected.has(join.rightSourceKey)) throw new ConfigurationError("Joins must form an ordered, connected source tree")
    connected.add(join.rightSourceKey)
  }
  if (connected.size !== input.sources.length) throw new ConfigurationError("Every read-model source requires a supported join")
  const byKey=new Map(input.sources.map(source=>[source.sourceKey,source]))
  for(const join of input.joins){ const left=byKey.get(join.leftSourceKey); const right=byKey.get(join.rightSourceKey); if(!left||!right) throw new ConfigurationError("Read model refused: a join references a source that is not declared. Fix: join only declared source keys."); if(!left.readableFields.has(join.leftKey)||!right.readableFields.has(join.rightKey)) throw new ConfigurationError("Read model refused: a join key is not a readable field of its source, so it could expose a hidden field. Fix: join on fields the sources list as readable."); if(!Number.isSafeInteger(join.maxExpansion)||join.maxExpansion<1) throw new ConfigurationError("Join maxExpansion must be positive") }
  for(const aggregate of input.aggregatePermissions){ const source=byKey.get(aggregate.sourceKey); if(!source) throw new ConfigurationError("Read model refused: an aggregate references a source that is not declared. Fix: aggregate only declared source keys."); if(aggregate.field&&!source.aggregatableFields.has(aggregate.field)) throw new ConfigurationError("Read model refused: an aggregate field is not aggregatable on its source. Fix: aggregate only fields the source lists as aggregatable."); for(const field of aggregate.groupBy??[]) if(!source.aggregatableFields.has(field)) throw new ConfigurationError("Read model refused: a grouping field is not aggregatable on its source. Fix: group only by fields the source lists as aggregatable.") }
  if(input.consistency.kind==="bounded-staleness"){ const maximum=input.consistency.maxStalenessMs; if(!Number.isSafeInteger(maximum)||maximum<0||input.sources.some(source=>source.maxStalenessMs===undefined||source.maxStalenessMs>maximum)) throw new ConfigurationError("Read model refused: its sources do not prove the bounded-staleness requirement. Fix: use sources that prove the bound, or relax the requirement.") }
  if(input.consistency.kind==="application-defined-snapshot"){ const coordinator=input.consistency.coordinatorKey; if(typeof coordinator!=="string"||!coordinator.trim()||typeof input.consistency.snapshotTokenFormat!=="string"||!input.consistency.snapshotTokenFormat.trim())throw new ConfigurationError("Read model snapshot consistency requires a coordinator key and a token format"); if(input.sources.some(source=>!source.snapshotCoordinatorKeys?.has(coordinator))) throw new ConfigurationError("Read model refused: not every source supports the snapshot coordinator, so a snapshot could not be proven. Fix: use sources that support the coordinator, or choose another consistency.") }
  if(!Number.isSafeInteger(input.maxSourceRows)||input.maxSourceRows<1||!Number.isSafeInteger(input.maxOutputRows)||input.maxOutputRows<1) throw new ConfigurationError("Read model row budgets must be positive")
  if(input.maxSourceRows>MAX_READ_MODEL_SOURCE_ROWS) throw new ConfigurationError(`Read model refused: its source row budget exceeds the hard limit of ${MAX_READ_MODEL_SOURCE_ROWS}. Fix: lower the budget.`)
  if(input.maxOutputRows>MAX_READ_MODEL_OUTPUT_ROWS) throw new ConfigurationError(`Read model refused: its output row budget exceeds the hard limit of ${MAX_READ_MODEL_OUTPUT_ROWS}. Fix: lower the budget.`)
  if(input.maxIndexedRows!==undefined&&(!Number.isSafeInteger(input.maxIndexedRows)||input.maxIndexedRows<1||input.maxIndexedRows>MAX_READ_MODEL_INDEXED_ROWS)) throw new ConfigurationError(`Read model refused: its indexed row budget must be a whole number from 1 to ${MAX_READ_MODEL_INDEXED_ROWS}. Fix: set maxIndexedRows inside that range, or remove it to use ${MAX_READ_MODEL_INDEXED_ROWS}.`)
  assertQueryBudget(input.budget)
  return cloneAndFreezeDefinition({...input,sources:input.sources.map(source=>({...source,
    readableFields:readonlySet(source.readableFields),filterableFields:readonlySet(source.filterableFields),
    sortableFields:readonlySet(source.sortableFields),aggregatableFields:readonlySet(source.aggregatableFields),
    ...(source.snapshotCoordinatorKeys ? {snapshotCoordinatorKeys:readonlySet(source.snapshotCoordinatorKeys)} : {}),
  }))})
}
