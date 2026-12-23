/**
 * The member lists the framework itself read from a link table. A record can carry any array a caller wrote, so only these
 * count; every other value (a literal, a copy, a JSON or structured clone, a proxy) is UNKNOWN. Not exported by the package.
 */
const genuine = new WeakSet<object>()

export function brandMembers(members: readonly string[]): readonly string[] {
  const own = Object.freeze([...members])
  genuine.add(own)
  return own
}

export function isGenuineMembers(value: unknown): value is readonly string[] {
  return genuine.has(value as object)
}
