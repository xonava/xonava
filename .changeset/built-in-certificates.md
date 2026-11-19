---
"@xonava/adapters": minor
"@xonava/testing": patch
"@xonava/core": patch
---

Built-in guarantee certificate sets (0.4.4). Each built-in adapter (`drizzle-pg`, `drizzle-mysql`, `drizzle-d1`) now exposes its build identity at `@xonava/adapters/drizzle-<dialect>-build` (`ADAPTER_PACKAGE_NAME`, `ADAPTER_PACKAGE_VERSION`, `ADAPTER_BUILD_ID`), and its release certificate set at `@xonava/adapters/<dialect>-certificate`. The build id is a SHA-256 over the adapter's relative-import closure in `dist/` and its shipped migrations. The release check emits the sets from proven evidence only and prints their pins, which deployers copy into `verifyCertificateSet`. See the certification spec, section "Built-in certificates", for what the sets do and do not yet prove.
