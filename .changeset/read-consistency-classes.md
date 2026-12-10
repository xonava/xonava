---
"@xonava/core": patch
"@xonava/adapters": patch
"@xonava/testing": patch
---

Read consistency classes. A read declares `strong`, `session`, `transaction`, `eventual` or `{ class: "bounded-stale", maxLagMs, fallbackToPrimary? }`; core selects the source that proves the class and fails closed with `ReadConsistencyUnprovableError` when none can (no transaction, lag unknown or over the bound, no source). Inside an operation transaction every class is promoted to `transaction`, so a weaker class never reads a replica that cannot see the transaction's writes. Replicas report lag through the new `SourceLagPort`; `createPgReplicationLagPort` and `createMySqlReplicationLagPort` implement it, and `pgDatasourceCapabilities`, `mySqlDatasourceCapabilities`, `d1DatasourceCapabilities` and `d1ReadSource` declare what each adapter proves (D1 never proves `transaction`). `TrustedPersistenceRouter.resolveRead` routes a read; a selection is issued by core and a forged, copied or cast one is refused. Additive and opt-in: a repository still proves `strong` only until its provider is given a `readSource`, and existing read model definitions load unchanged. New `@xonava/testing/contracts/read-consistency`.
