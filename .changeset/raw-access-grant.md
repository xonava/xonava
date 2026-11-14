---
"@xonava/core": patch
---

Raw provider access now opens only with a core-issued grant bound to one datasource. New `issueRawDataAccessGrant` (infrastructure code only) returns a frozen `RawDataAccessGrant`; `openRawDataAccess(grant, datasourceKey)` refuses plain objects, copies, JSON round-trips, prototype derivatives and grants for another datasource with `ForbiddenError`. No operation context exposes the issuing factory. `defineInfrastructureRawDataAccess` is deprecated until 0.5.0: its structural result no longer grants raw access.
