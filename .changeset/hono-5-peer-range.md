---
"@xonava/adapters": patch
---

`@xonava/adapters/hono` supports Hono 5 as well as Hono 4: the optional `hono` peer range widens from `^4.0.0` to `^4.0.0 || ^5.0.0`. The adapter source is unchanged; the Hono tests and a typecheck run against both majors.
