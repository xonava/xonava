---
"@xonava/adapters": minor
"@xonava/testing": patch
---

The MySQL Drizzle repository now honours `findMany` `projection`: it selects exactly the projected columns, as the PostgreSQL and D1 repositories already did. Previously every column was returned regardless of the projection, so a caller asking for two fields received the whole row. An unmapped projection field is refused with a `ValidationError`, as on the other dialects. This is a minor bump because MySQL results change shape for callers that pass a projection.
