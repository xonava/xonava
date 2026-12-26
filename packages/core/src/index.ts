// Root-level API is intentionally small. Capability families live behind the
// named package subpaths recorded in approvedFrameworkExports.json.
export { defineEntity } from "./entity/defineEntity"
export { compileEntity, isCompiledEntityDefinition } from "./entity/compileEntity"
export type { BrandedEntityDefinition, EntityDefinition, EntityDefinitionInput } from "./entity/defineEntity"
export type { CompiledEntityDefinition } from "./entity/compileEntity"
export { createOperation } from "./operation/createOperation"
export { runOperation, runOperationDetailed } from "./operation/operationPipeline"
export { OperationCommittedEffectError } from "./operation/atomicBatchOperationPipeline"
export type { OperationDefinition } from "./operation/operationDefinition"
export type { OperationOutcome } from "./operation/operationPipeline"
export type { OperationRunner } from "./operation/createOperation"
