---
"@xonava/adapters": minor
"@xonava/testing": patch
"@xonava/core": patch
---

Built-in guarantee certificate sets (0.4.4). Each built-in adapter (`drizzle-pg`, `drizzle-mysql`, `drizzle-d1`) now exposes its build identity at `@xonava/adapters/drizzle-<dialect>-build` (`ADAPTER_PACKAGE_NAME`, `ADAPTER_PACKAGE_VERSION`, `ADAPTER_BUILD_ID`), and its release certificate set at `@xonava/adapters/<dialect>-certificate`. The build id is a SHA-256 over the adapter's relative-import closure in `dist/` and its shipped migrations. The release check emits the sets from proven evidence only and prints their pins, which deployers copy into `verifyCertificateSet`. The conformance suites behind the sets call the adapter's public API (the built `dist/`) against a database migrated with the shipped migrations, with an adversarial case per guarantee, and the certification's migration state, schema version and ids are the ones the suite read back from the database's `xonava_schema_version` table (the emitter refuses evidence that differs from the shipped migration files). See the certification spec, section "Built-in certificates", for the table of what each guarantee's evidence exercises and what the sets do not prove.
