---
"@xonava/core": patch
---

Fix: text that starts with a byte order mark (U+FEFF) came back without it from an encrypted field, an encrypted document and a
subject-encrypted value. The stored values were complete, so they read correctly now.
