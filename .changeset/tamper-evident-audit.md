---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Tamper-evident audit (opt-in). Audit records can be sealed with a keyed HMAC in the business transaction and linked asynchronously into per-scope hash chains. New: `createAuditKeyring` and `createAuditSealer` (keys come through the secrets contract, with key ids and rotation), `chainAuditRecords`, `verifyAuditChain`, signed checkpoints for an external anchor, chain-aware retention that leaves signed prune markers, erasure receipts for 0.11, and a signed export. PostgreSQL migration 0015, MySQL 0017 and D1 0016 add nullable columns and the `audit_chain_markers` table; nothing changes for an application that passes no sealer. `activateAuditChain` adopts the records written before protection and writes a signed activation record, after which an unsealed record is a finding. The CLI gains `audit activate`, `audit link`, `audit verify`, `audit checkpoint` and `audit export`. See `docs/spec/audit-chain.md` for exactly what is and is not detected.
