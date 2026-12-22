---
"@xonava/adapters": minor
---

Opt-in PostgreSQL row-level security generated from ABAC policies, as a second line of defence under the repository. New on `@xonava/adapters/drizzle-pg`: `definePgRowSecurity` and `pgRowSecurityProject`, and a `rowSecurity` option of `createDrizzlePersistenceProvider` that sets a signed context in each transaction. The CLI gains `rls sql` and `rls diff`, and `doctor` checks roles, enforcement and drift. A policy the generated SQL does not know refuses its table until it is applied again. MySQL and D1 refuse the option. No framework migration; nothing changes for an application that does not pass the option. See `docs/guides/row-level-security.md`.
