type PolicyEffect = "allow" | "deny"

export interface TieredExpressionOps<TExpression> {
  alwaysTrue(): TExpression
  alwaysFalse(): TExpression
  and(expressions: TExpression[]): TExpression
  or(expressions: TExpression[]): TExpression
  not(expression: TExpression): TExpression
}

export function buildTieredPolicyOutcome<TPolicy, TExpression>(args: {
  policies: TPolicy[]
  getPriority(policy: TPolicy): number
  getEffect(policy: TPolicy): PolicyEffect
  getMatch(policy: TPolicy): TExpression
  ops: TieredExpressionOps<TExpression>
}): TExpression {
  const groupedByPriority = new Map<number, TPolicy[]>()
  for (const policy of args.policies) {
    const priority = args.getPriority(policy)
    const tier = groupedByPriority.get(priority)
    if (tier) tier.push(policy)
    else groupedByPriority.set(priority, [policy])
  }

  // Built from the lowest tier up, right-nested: R_k = (A_k AND NOT D_k) OR (NOT M_k AND R_{k+1}), where A_k, D_k and M_k
  // are the allow, deny and any match of tier k and R_(last+1) is FALSE. Kleene AND distributes over OR, so this has the
  // same truth table as OR_k(NOT M_1 AND ... AND NOT M_(k-1) AND A_k AND NOT D_k), whose "no higher tier matched" chain
  // is embedded in every clause and makes the tree quadratic in the number of tiers. Here each policy match appears at
  // most three times, so the size is linear in the number of policies.
  const sortedPriorities = Array.from(groupedByPriority.keys()).sort((a, b) => a - b)
  let outcome: TExpression | undefined
  for (const [position, priority] of sortedPriorities.entries()) {
    const tierPolicies = groupedByPriority.get(priority)!
    const tierMatched = args.ops.or(tierPolicies.map((policy) => args.getMatch(policy)))
    const tierAllowMatched = args.ops.or(
      tierPolicies
        .filter((policy) => args.getEffect(policy) === "allow")
        .map((policy) => args.getMatch(policy)),
    )
    const tierDenyMatched = args.ops.or(
      tierPolicies
        // Fail closed: any effect other than an explicit "allow" denies.
        .filter((policy) => args.getEffect(policy) !== "allow")
        .map((policy) => args.getMatch(policy)),
    )
    // The top tier keeps the leading "no higher tier matched" TRUE of the original shape, so a single-tier scope is unchanged.
    const allowedHere = position === sortedPriorities.length - 1
      ? args.ops.and([args.ops.alwaysTrue(), tierAllowMatched, args.ops.not(tierDenyMatched)])
      : args.ops.and([tierAllowMatched, args.ops.not(tierDenyMatched)])
    outcome = outcome === undefined
      ? allowedHere
      : args.ops.or([allowedHere, args.ops.and([args.ops.not(tierMatched), outcome])])
  }
  return outcome ?? args.ops.alwaysFalse()
}
