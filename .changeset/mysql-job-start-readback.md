---
"@xonava/adapters": patch
---

MySQL job store: `start` reads the started row back in the transaction of its UPDATE. Previously a release, cancel or expiry committing between the two statements made a start that had counted its attempt report `INVALID_STATE`.
