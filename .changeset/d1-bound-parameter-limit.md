---
"@xonava/adapters": patch
---

D1: `in` lists of more than 10 values bind one JSON parameter, so large filters and includes no longer exceed D1's limit of 100 bound parameters. A repository statement that would still exceed it is refused with a validation error. Job and outbox table retention delete ids in groups.
