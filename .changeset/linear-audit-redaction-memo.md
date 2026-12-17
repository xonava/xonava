---
"@xonava/core": patch
---

The audit sanitizer's text redaction now stays linear-time on inputs dense in `@`: its per-`@` memo is a typed array, not a `Map` whose growth made the cost measurably superlinear (about 5x faster on a 3.2 MB adversarial input). Output is unchanged.
