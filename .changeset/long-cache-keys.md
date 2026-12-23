---
"@xonava/core": patch
"@xonava/adapters": patch
---

A cached list or detail read with a long query no longer fails with a 500. When the literal cache key would exceed 2048 bytes, the query part is replaced by its SHA-256 (`buildBoundedKey`); a query that cannot be keyed at all is served uncached. Keys that already fitted are unchanged.
