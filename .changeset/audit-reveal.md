---
"@xonava/core": patch
"@xonava/adapters": patch
---

Audit field classification `reveal`: a statically declared, per-field opt-in that keeps a value readable (a legal name, an effective date) where the sanitizer would redact it. Refused for credential-like names, encrypted and confidential or restricted fields. Default behaviour is unchanged.
