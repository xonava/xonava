/**
 * Removes the legal-hold condition from a recorded statement, so a scripted expectation states the rest of it exactly.
 * That the condition is on every delete is proven by `deletionPaths.test.ts` and, on the databases, by the governance suites.
 */
export function withoutHoldGuard(text: string): string {
  // PostgreSQL's snapshot gate is part of the condition.
  let out = text.replace(/\(SELECT CASE WHEN current_setting\('transaction_isolation'\) = 'read committed' THEN true ELSE EXISTS \(SELECT 1 FROM \S*governance_gate g WHERE g\.id = 1 FOR SHARE\) END\) AND /g, "")
  for (;;) {
    const found = /\((?:EXISTS \(SELECT 1 FROM \S*governance_gate\S* g |NOT EXISTS \(SELECT 1 FROM \S*governance_holds\S* h )/.exec(out)
    if (!found) return out
    let depth = 0
    let end = found.index
    for (; end < out.length; end++) {
      if (out[end] === "(") depth++
      else if (out[end] === ")" && --depth === 0) break
    }
    const before = out.slice(0, found.index)
    const after = out.slice(end + 1)
    const lead = / (AND|and) $/.exec(before)
    if (lead && after.startsWith(")")) out = unwrap(before.slice(0, -lead[0].length), after)
    else if (lead) out = before.slice(0, -lead[0].length) + after
    else if (/^ (AND|and) /.test(after)) out = before + after.replace(/^ (AND|and) /, "")
    else out = before.replace(/ WHERE $/, "") + after
  }
}

/** Drizzle's `and(a, guard)` leaves `(a)` behind: drop the parentheses when they hold one term. */
function unwrap(before: string, after: string): string {
  let depth = 0
  for (let start = before.length - 1; start >= 0; start--) {
    if (before[start] === ")") depth++
    else if (before[start] === "(") {
      if (depth > 0) { depth--; continue }
      let level = 0
      const top = [...before.slice(start + 1)].filter((char) => (char === "(" ? level++ === 0 && false : char === ")" ? level-- && false : level === 0)).join("")
      return / (and|or) /i.test(top) ? before + after : before.slice(0, start) + before.slice(start + 1) + after.slice(1)
    }
  }
  return before + after
}
