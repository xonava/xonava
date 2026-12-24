---
"@xonava/adapters": patch
---

Generated create, update and delete (and bulk import) on an entity with a durable audit guarantee no longer answer 500 on PostgreSQL and MySQL: the entry is staged in the outbox inside the write's transaction. On a provider without interactive transactions (D1) the request is refused with a configuration error that names the fix (use `"atomic"`), unless the entity declares the optional best-effort fallback.
