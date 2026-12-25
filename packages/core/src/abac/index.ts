/**
 * Permissions on their own: policies in, decisions out. Start with `createAccessControl`; the rest are the functions it is
 * built from. They live in `../domain` and are the same objects `@xonava/core/domain` exports, so a bundle verified through
 * one import is accepted by the other.
 */
export * from "./accessControl"

export * from "../domain/abacPolicySchema"
export * from "../domain/abacTypes"
export * from "../domain/abacCatalog"
export * from "../domain/abacConditionCompiler"
export * from "../domain/abacPolicyNormalizer"
export * from "../domain/abacBundleFactory"
export * from "../domain/abacBundleIntegrity"
export * from "../domain/abacAuthorizer"
export * from "../domain/abacDecision"
export * from "../domain/abacCapabilities"
export * from "../domain/abacTierDecision"
export * from "../domain/abacReadScope"
export * from "../domain/abacReadSet"
export * from "../domain/abacWrite"
export * from "../domain/abacExplain"
export * from "../domain/authorizationPlanExplain"
export * from "../domain/fieldAccess"
export * from "../domain/coercePolicyValue"
export * from "../domain/policyTierResolver"
export * from "../domain/predicateSimplifier"
export type { AbacPolicyProvider, ResolveAbacPoliciesInput } from "../security/abacPolicyProvider"

// What reading a scope and handling a refusal needs.
export * from "../domain/predicate"
export { evaluatePredicate } from "../domain/evaluatePredicate"
export { ConfigurationError, ForbiddenError, InvalidPolicyConfigurationError, ValidationError } from "../domain/errors"
