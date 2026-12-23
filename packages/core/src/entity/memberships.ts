/**
 * Membership fields: virtual, read-only fields backed by a link table ("staff assigned to this appointment").
 * A policy asks `includes`; lists compile it to a correlated EXISTS, and record decisions read the members a
 * repository attached to the row. The attached property is non-enumerable, so it never reaches a response, audit
 * value, cache payload or outbox record. A copy of the row loses it, and an absent field is UNKNOWN: an allow
 * grants nothing and a deny still applies.
 */
import { brandMembers } from "../domain/membershipBrand"
import { ConfigurationError } from "../domain/errors"
import type { PredicateNode } from "../domain/predicate"
import type { EntityDescriptor } from "../persistence/provider"

const ATTACHED = new WeakMap<object, readonly string[]>()

export function assertEntityMemberships<T>(entity: EntityDescriptor<T>): void {
  const memberships = entity.memberships
  if (memberships === undefined) return
  const fail = (name: string, why: string, fix: string): never => {
    throw new ConfigurationError(`Membership "${name}" of entity "${entity.name}" refused: ${why}. Fix: change the declaration: ${fix}.`)
  }
  for (const [name, membership] of Object.entries(memberships)) {
    const { link, rowField, memberField } = membership
    if (Object.hasOwn(entity.fields, name)) fail(name, "it has the name of a field", "give the membership its own name")
    if (!link || typeof link !== "object" || !link.fields) fail(name, "it has no link descriptor", "set link to the link table's EntityDescriptor")
    if (link === (entity as unknown) || (link.name === entity.name && link.namespace === entity.namespace)) fail(name, "the link is the entity itself", "use a separate link table")
    if (!Object.hasOwn(link.fields, rowField) || !Object.hasOwn(link.fields, memberField)) fail(name, "the link lacks rowField or memberField", "name two fields of the link descriptor")
    if (entity.tenantField !== undefined && link.tenantField === undefined) fail(name, "the entity is tenant scoped and the link is not", "declare tenantField on the link descriptor")
  }
}

export function membershipNames<T>(entity: EntityDescriptor<T>): readonly string[] {
  return entity.memberships === undefined ? [] : Object.keys(entity.memberships)
}

export function predicateUsesMembership(predicate: PredicateNode): boolean {
  if (predicate.kind === "condition") return predicate.op === "memberIncludes"
  if (predicate.kind === "not") return predicateUsesMembership(predicate.filter)
  return predicate.kind !== "literal" && predicate.filters.some(predicateUsesMembership)
}

/** Puts the members on the row itself, hidden from enumeration and serialization. */
export function attachMemberships(row: object, members: Readonly<Record<string, readonly string[]>>): void {
  const names = Object.keys(members)
  for (const name of names) Object.defineProperty(row, name, { value: brandMembers(members[name]!), enumerable: false, configurable: true })
  ATTACHED.set(row, names)
}

/** Keeps the hidden members on a copy the framework itself made of a repository row. */
export function carryMemberships<T>(from: unknown, to: T): T {
  if (from === to || typeof from !== "object" || from === null || typeof to !== "object" || to === null) return to
  const names = ATTACHED.get(from)
  if (names === undefined || Object.isFrozen(to)) return to
  attachMemberships(to, Object.fromEntries(names.map((name) => [name, (from as Record<string, readonly string[]>)[name]!])))
  return to
}
