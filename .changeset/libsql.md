---
"@xonava/adapters": minor
---

`createLibsqlDatabase` in `@xonava/adapters/libsql` gives a `@libsql/client` client the database shape of the D1 stores, so everything in `@xonava/adapters/drizzle-d1`, its migrations and `xonava migrate` run on a libSQL database file or server. Batches are atomic, reads go to the primary, embedded replicas are refused, and integers above 2^53 are never rounded. The D1 suites run on a local libSQL file; a libSQL server is not proven yet.

On D1, a predicate that compares a text column with a `Date` now binds its ISO text. Before, D1 refused the statement. The D1 job store replaces U+0000 in failure text with U+FFFD, as the PostgreSQL one does.
