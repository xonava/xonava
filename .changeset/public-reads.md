---
"@xonava/core": patch
"@xonava/adapters": patch
---

Add opt-in public reads. An entity can declare `publicRead` (anonymous ABAC policies, an explicit field projection and query limits) so its list and detail CRUD routes can be bound to a `public` route. The anonymous request flows through the normal authorization, scope, soft-delete, budget and projection pipeline, is rate limited by client identity, never mixes cache entries with authenticated reads, and is documented in OpenAPI with `security: []` and only the projected fields. Create, update and delete stay authenticated-only.
