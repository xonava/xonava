---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Live updates (opt-in): tell connected clients that something changed, so they read it again through the normal route. `@xonava/core/live` has authorized topics, a hub that checks access when a connection opens, at an interval and when the authority lapses, revocation across processes, limits with defaults, and a versioned protocol. `@xonava/adapters/live-node` serves it over the optional peer `ws`, `@xonava/adapters/live-cloudflare` in a hibernating Durable Object per scope, and `@xonava/adapters/live-postgres` connects several processes through `LISTEN/NOTIFY`. `runLiveBusContractTests` in `@xonava/testing` proves a bus of your own.
