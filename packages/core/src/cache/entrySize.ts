const textEncoder = new TextEncoder()

/**
 * Whether a cache value takes more than `maxBytes` UTF-8 bytes as JSON. The measure belongs to no backend: it is the size
 * of the answer, not of what an adapter makes of it. A JSON value is counted exactly as `JSON.stringify` writes it; a
 * bigint counts as its decimal text in quotes, a set as an array, and a map as an array of `[key, value]` pairs.
 *
 * Counting stops at the limit, so a huge value costs no more than one that just fits. A value that cannot be measured (a
 * function, a class instance without `toJSON`, a cycle, a getter that throws) counts as too large: it is not stored.
 */
export function exceedsEntryBytes(value: unknown, maxBytes: number): boolean {
  try {
    return left(value, maxBytes) < 0
  } catch {
    // Also a cycle whose limit is larger than the stack is deep.
    return true
  }
}

/** What remains of `budget` after `value`; negative as soon as it is spent. */
function left(value: unknown, budget: number): number {
  // Every value takes at least one byte. Stopping here also ends a cycle as soon as the budget is spent.
  if (budget < 1) return -1
  switch (typeof value) {
    case "string": return leftAfterText(value, budget)
    case "bigint": return leftAfterText(value.toString(), budget)
    // Not a finite number: JSON writes null, as it does for an undefined array item.
    case "number": return budget - (Number.isFinite(value) ? String(value).length : 4)
    case "boolean": return budget - (value ? 4 : 5)
    case "undefined": return budget - 4
    case "object": return value === null ? budget - 4 : leftAfterObject(value, budget)
    default: return -1
  }
}

function leftAfterText(text: string, budget: number): number {
  // One UTF-16 unit is at least one byte, so a long text is refused without encoding it.
  return text.length + 2 > budget ? -1 : budget - textEncoder.encode(JSON.stringify(text)).byteLength
}

function leftAfterObject(value: object, budget: number): number {
  // The opening bracket. Each member then pays for the comma or the closing bracket after it.
  let rest = budget - 1
  let members = 0
  if (Array.isArray(value) || value instanceof Map || value instanceof Set) {
    for (const item of value as Iterable<unknown>) {
      rest = left(item, rest) - 1
      if (rest < 0) return rest
      members++
    }
  } else {
    const toJSON = (value as { toJSON?: unknown }).toJSON
    if (typeof toJSON === "function") return left(toJSON.call(value), budget)
    const prototype = Object.getPrototypeOf(value) as unknown
    if (prototype !== Object.prototype && prototype !== null) return -1
    for (const key of Object.keys(value)) {
      const item = (value as Record<string, unknown>)[key]
      if (item === undefined) continue
      rest = left(item, leftAfterText(key, rest) - 1) - 1
      if (rest < 0) return rest
      members++
    }
  }
  return members === 0 ? rest - 1 : rest
}
