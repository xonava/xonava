import { assertEncryptedPredicate, hasEncryptedFields, type EncryptionEntity } from "@xonava/core/encryption"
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
  const encrypted = entity as unknown as EncryptionEntity
  if (!hasDurableFields(entity) && !hasEncryptedFields(encrypted)) return deps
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
            // A condition the database cannot answer on an encrypted field is refused for every route, not only for lists.
            assertEncryptedPredicate(encrypted, policy.compiledConditions)
          } catch (error) {
            // A malformed literal in a stored policy is a configuration fault, not a bad request.
            throw error instanceof ValidationError ? new ConfigurationError(`ABAC policy ${policy.source.policyId} compares a durable-codec or encrypted field in a way it cannot be compared. Fix: compare against the encoded value, declare a blindIndex for eq, neq and in, or compare another field.`) : error
          }
        }
        if (isVerifiedAbacBundle(bundle)) checked.add(bundle)
        return bundle
      },
    },
  }) as FrameworkAdapterDeps
}
