---
"@xonava/core": minor
"@xonava/adapters": minor
---

Query monitoring and index advice (opt-in). `@xonava/adapters/query-monitor` records duration, rows and calls per statement shape for
node-postgres, mysql2 and D1, per route, operation or job, with slow-query and repeated-query callbacks, and never a value.
`xonava explain --from <file>` plans the recorded shapes and names the route that needs an index. `runWithin` is new on the HTTP
adapter options, the operation environment and the dispatcher config.
