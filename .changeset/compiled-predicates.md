---
"@xonava/core": minor
---

Cheaper decisions for large policy bundles and rule sets, same results.

- The policies and action scopes of a verified bundle, and the rules of a compiled rule set, are turned into closures once they are used repeatedly (never into source text, so this runs under a strict CSP and on edge runtimes). Forged, copied or JSON round-tripped bundles are interpreted as before.
- A record decision looks only at the policies that name the action or capability, and in a large bundle skips those whose first equality cannot hold.
- `evaluateRuleSet` with `trace: "none"` no longer visits every rule.
- Decisions, evidence and errors are unchanged; a seeded differential compares them with the interpreter. Nothing to configure; measurements are in `docs/performance/0.10-compiled.md`.
