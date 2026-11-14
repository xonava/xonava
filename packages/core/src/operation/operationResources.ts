import { ConfigurationError, ForbiddenError } from "../domain"

export type OperationResourceKind = "entity" | "read-model" | "port"
export type OperationResourceAccess = "read" | "write"

export interface OperationResourceDeclaration {
  readonly kind: OperationResourceKind
  readonly key: string
  readonly access: OperationResourceAccess
  readonly source?: string
}

/**
 * Declarative data authority for an ordinary application operation.
 * Datasource keys are logical routing identities; they do not grant access.
 */
export interface OperationDataAccessDeclaration {
  readonly kind: "declared"
  readonly datasourceKey: string
  readonly resources: readonly OperationResourceDeclaration[]
}

/**
 * Raw provider authority is deliberately not part of OperationDefinition.
 * Infrastructure code must opt into this separately and carry review evidence.
 */
export interface InfrastructureRawDataAccessCapability {
  readonly kind: "infrastructure-raw"
  readonly datasourceKey: string
  readonly justification: string
  readonly reviewKey: string
}

declare const rawDataAccessGrantBrand: unique symbol

/**
 * Core-issued authority to open raw provider access for exactly one datasource.
 * Only `issueRawDataAccessGrant` produces one; a structurally identical object, a copy or a cast is refused.
 */
export interface RawDataAccessGrant extends InfrastructureRawDataAccessCapability {
  readonly [rawDataAccessGrantBrand]: true
}

const issuedGrants = new WeakSet<object>()

export function defineOperationDataAccess(
  declaration: OperationDataAccessDeclaration,
): OperationDataAccessDeclaration {
  if (!declaration || typeof declaration !== "object" || declaration.kind !== "declared") throw new ConfigurationError("Operation data access kind must be declared.")
  assertNonEmpty(declaration.datasourceKey, "Operation datasource key")
  if (!Array.isArray(declaration.resources) || declaration.resources.length === 0) {
    throw new ConfigurationError("Operation data access must declare at least one resource.")
  }
  const seen = new Set<string>()
  const resources = declaration.resources.map((resource) => {
    if (!resource || typeof resource !== "object") throw new ConfigurationError("Operation resource must be an object.")
    if (!(["entity", "read-model", "port"] as const).includes(resource.kind)) {
      throw new ConfigurationError("Operation resource kind is invalid.")
    }
    if (!(["read", "write"] as const).includes(resource.access)) {
      throw new ConfigurationError("Operation resource access is invalid.")
    }
    assertNonEmpty(resource.key, "Operation resource key")
    const identity = `${resource.kind}:${resource.key}`
    if (seen.has(identity)) throw new ConfigurationError(`Duplicate operation resource declaration: ${identity}.`)
    seen.add(identity)
    if (resource.source !== undefined) assertNonEmpty(resource.source, "Operation resource datasource")
    return Object.freeze({ kind: resource.kind, key: resource.key, access: resource.access, ...(resource.source ? { source: resource.source } : {}) })
  })
  return Object.freeze({ kind: "declared", datasourceKey: declaration.datasourceKey, resources: Object.freeze(resources) })
}

/**
 * @deprecated Returns a validated structural description that no longer opens raw access on its own;
 * use `issueRawDataAccessGrant` and `openRawDataAccess`. Removed in 0.5.0.
 */
export function defineInfrastructureRawDataAccess(
  capability: InfrastructureRawDataAccessCapability,
): InfrastructureRawDataAccessCapability {
  if (!capability || typeof capability !== "object" || capability.kind !== "infrastructure-raw") throw new ConfigurationError("Infrastructure raw access kind is invalid.")
  assertNonEmpty(capability.datasourceKey, "Infrastructure datasource key")
  assertNonEmpty(capability.justification, "Infrastructure raw-access justification")
  assertNonEmpty(capability.reviewKey, "Infrastructure raw-access review key")
  return Object.freeze({ ...capability })
}

/** Issues a frozen grant bound to `capability.datasourceKey`. Infrastructure code only: never hand this factory to operation code. */
export function issueRawDataAccessGrant(capability: InfrastructureRawDataAccessCapability): RawDataAccessGrant {
  const grant = Object.freeze({ ...defineInfrastructureRawDataAccess(capability) }) as RawDataAccessGrant
  issuedGrants.add(grant)
  return grant
}

/** Opens raw access for `datasourceKey`, only by presenting a core-issued grant for that same datasource. */
export function openRawDataAccess(grant: RawDataAccessGrant, datasourceKey: string): InfrastructureRawDataAccessCapability {
  if (!grant || typeof grant !== "object" || !issuedGrants.has(grant)) throw new ForbiddenError("Raw data access requires a core-issued grant.")
  if (grant.datasourceKey !== datasourceKey) throw new ForbiddenError("Raw data access grant is bound to a different datasource.")
  return grant
}

function assertNonEmpty(value: string, label: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ConfigurationError(`${label} must be non-empty.`)
  }
}
