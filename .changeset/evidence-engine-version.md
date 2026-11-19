---
"@xonava/testing": patch
---

Guarantee evidence records the database engine and version it ran against, and the D1 suite identifies the Miniflare emulator. The conformance evidence producer reads its guarantee vocabulary from `@xonava/core/bootstrap`; its private copy and the parity test that held the two together are removed.
