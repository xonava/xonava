---
"@xonava/adapters": patch
---

D1: claiming many due schedules (from about 30), or many jobs through a session without `UPDATE ... RETURNING` (from about 50), no longer fails on D1's limit of 100 bound parameters. A claim now binds its ids and tokens as one JSON parameter; atomicity and fencing are unchanged.
