---
"@xonava/adapters": patch
---

MySQL: concurrent job claims no longer deadlock each other. The dead-letter sweep now locks only the exhausted rows it finds, instead of the index range it searched, so a `claimDue` no longer fails after repeated deadlocks under many dispatchers.
