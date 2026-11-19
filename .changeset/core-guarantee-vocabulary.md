---
"@xonava/core": patch
---

Re-exports `GUARANTEE_IDS`, `V1_REQUIRED_GUARANTEES` and the `GuaranteeId` and `V1AdapterKey` types from `@xonava/core/bootstrap`, so release tooling and conformance suites share one guarantee list with the certificate verifier. No behaviour change.
