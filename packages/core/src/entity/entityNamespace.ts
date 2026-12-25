/**
 * Default per-entity namespace: `${moduleKey}:${name}`, or
 * `${moduleKey}:${namespace}:${name}` when the entity declares a persistence
 * namespace. Entity names are unique only within a module and persistence
 * namespace, so defaults are qualified by both; entities without a namespace
 * keep the original two-segment form, so their idempotency namespaces are
 * unchanged. Injective: neither the module key nor the entity name may contain
 * ":" (validateEntity), so the form without a namespace has exactly two
 * segments and every form with a non-empty namespace has at least three. An
 * absent namespace and "" are the same persistence namespace. Used for the
 * default idempotency namespace and, under the reserved "entity:" prefix, the
 * default cache tag and key prefix.
 */
export function defaultEntityNamespace(moduleKey: string, entity: { readonly name: string; readonly namespace?: string }): string {
  return entity.namespace ? `${moduleKey}:${entity.namespace}:${entity.name}` : `${moduleKey}:${entity.name}`
}
