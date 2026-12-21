import { ConfigurationError, ValidationError, isVerifiedAbacBundle } from "@xonava/core/domain"
import { assertDurablePredicate, hasDurableFields, type DurableCodecEntity } from "@xonava/core/persistence"
import type { FrameworkAdapterDeps } from "../server"

/**
 * An ABAC policy that compares a durable-codec field follows the rule of every other predicate on it: the codec must declare the
 * property the operator needs, and the literals are in the encoded form (see `assertDurablePredicate`). Bundles are resolved per
 * request, so the rule is applied to each bundle the entity's handlers resolve, before any decision or scope is built from it.
 * Without codec fields the dependencies are returned as they are.
 */
export function withDurableAbacGuard(entity: DurableCodecEntity, deps: FrameworkAdapterDeps): FrameworkAdapterDeps {
  if (!hasDurableFields(entity)) return deps
  // A verified bundle is deep-frozen, so one that passed the check for this entity passes it every time.
  const checked = new WeakSet<object>()
  return Object.create(deps, {
    resolveAbacBundle: {
      enumerable: true,
      value: async (args: Parameters<FrameworkAdapterDeps["resolveAbacBundle"]>[0]) => {
        const bundle = await deps.resolveAbacBundle(args)
        if (bundle === null || checked.has(bundle)) return bundle
        for (const policy of bundle.policies) {
          try {
            assertDurablePredicate(entity, policy.compiledConditions)
          } catch (error) {
            // A malformed literal in a stored policy is a configuration fault, not a bad request.
            throw error instanceof ValidationError ? new ConfigurationError(`ABAC policy ${policy.source.policyId} compares a durable-codec field with a value that is not in its encoded form. Fix: compare against the encoded value, or compare a field without a durable codec.`) : error
          }
        }
        if (isVerifiedAbacBundle(bundle)) checked.add(bundle)
        return bundle
      },
    },
  }) as FrameworkAdapterDeps
}
