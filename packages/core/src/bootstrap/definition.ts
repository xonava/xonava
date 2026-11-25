import type { ExecutionScope } from "../domain/executionScope.js"
import type { RouteExposure } from "../domain/routeExposure.js"
import type { DurableFormatRegistration } from "../serialization/formatRegistry.js"
import type { GuaranteeId } from "../spec/guarantees.js"
import type { OperationDefinition, OperationKind, ReadOperationExposure } from "../operation/operationDefinition.js"

export const DEFINITION_KINDS = ["entity", "operation", "readModel", "event", "consumer", "job", "schedule", "workflow", "route", "datasource", "delegationRule", "scopeResolver", "policy"] as const
export type FrameworkDefinitionKind = typeof DEFINITION_KINDS[number]
export interface FrameworkDefinitionIdentity { readonly key: string; readonly definitionVersion: number }
export interface FrameworkReference { readonly kind: FrameworkDefinitionKind; readonly key: string; readonly minimumVersion?: number; readonly allowCycle?: boolean }
export interface RuntimePortRequirement { readonly key: string; readonly capability: string; readonly optional?: boolean }
export interface ReadinessRequirement { readonly key: string; readonly description: string }
export interface DurableFormatRequirement { readonly formatId: string; readonly readableVersions: readonly number[]; readonly writableVersion?: number }
export interface FrameworkDefinition extends FrameworkDefinitionIdentity {
  readonly kind: FrameworkDefinitionKind; readonly references?: readonly FrameworkReference[]; readonly requiredCapabilities?: readonly string[]
  readonly requiredGuarantees?: readonly GuaranteeId[]; readonly requiredFormats?: readonly DurableFormatRequirement[]
  readonly requiredPorts?: readonly RuntimePortRequirement[]; readonly readiness?: readonly ReadinessRequirement[]
  readonly datasourceKey?: string; readonly policyKey?: string; readonly eventKeys?: readonly string[]; readonly operationKeys?: readonly string[]; readonly workflowKeys?: readonly string[]
  readonly config?: Readonly<Record<string, unknown>>
}
export type CompiledScopeResolutionDefinition =
  | { readonly kind: "fixed"; readonly scope: ExecutionScope }
  | { readonly kind: "resolver"; readonly resolverKey: string; readonly allowedTargetKinds: readonly ExecutionScope["kind"][] }
/**
 * An operation registered in the framework registry. `operationKind` and `readExposure` are the compile-time view of the
 * operation's own definition (`operationRegistration` derives them), and `compileFramework` uses them to refuse a route
 * that would reach an operation it must not: an `internal` read is never routable, only a `public` read may be bound to a
 * public route, and a public route never binds a mutation. A route to an operation that declares no `operationKind` is refused.
 */
export interface OperationRegistration extends FrameworkDefinition {
  readonly kind: "operation"
  readonly operationKind?: OperationKind
  /** Present for a read: the exposure the read declares. */
  readonly readExposure?: ReadOperationExposure
}
/** Builds the registry entry of an operation from its definition, so the compile-time route checks see what the operation declares. */
export function operationRegistration(
  definition: Pick<OperationDefinition<never, unknown>, "key" | "kind"> & { readonly exposure?: ReadOperationExposure },
  identity: Omit<FrameworkDefinition, "kind" | "key">,
): OperationRegistration {
  return { ...identity, kind: "operation", key: definition.key, operationKind: definition.kind, ...(definition.kind === "read" && definition.exposure !== undefined ? { readExposure: definition.exposure } : {}) }
}
export interface RouteDefinition extends FrameworkDefinition {
  readonly kind: "route"; readonly method: string; readonly path: string; readonly operationKey: string; readonly exposure: RouteExposure
  readonly scopeResolution?: CompiledScopeResolutionDefinition; readonly authorizationPlanKey?: string
  readonly inputPolicy?: Readonly<Record<string, unknown>>; readonly outputPolicy?: Readonly<Record<string, unknown>>
  readonly mutation?: { readonly allowed: false } | { readonly allowed: true; readonly idempotencyRequirement: "required" | "optional" | "forbidden" }
}
export interface DatasourceDefinition extends FrameworkDefinition { readonly kind: "datasource"; readonly adapter: string; readonly adapterBuildId?: string; readonly capabilities: readonly string[]; readonly topology?: Readonly<Record<string, string | number | boolean>> }
export interface DelegationRuleDefinition extends FrameworkDefinition { readonly kind: "delegationRule"; readonly fromKinds: readonly ExecutionScope["kind"][]; readonly toKinds: readonly ExecutionScope["kind"][]; readonly capabilities: readonly string[]; readonly maximumDepth?: number; readonly allowImpersonation?: boolean }
export interface ScopeResolverDefinition extends FrameworkDefinition { readonly kind: "scopeResolver"; readonly allowedTargetKinds: readonly ExecutionScope["kind"][] }
export interface DurableFormatDefinition extends DurableFormatRegistration { readonly readableVersions?: readonly number[] }
