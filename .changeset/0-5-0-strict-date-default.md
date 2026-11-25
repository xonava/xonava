---
"@xonava/core": minor
---

ABAC `date` fields are now strictly validated by default: only a real `YYYY-MM-DD` string is accepted, and a `Date`, number or other type is refused with a `ValidationError` before authorization. Set `strictDate: false` in a field's catalog entry to keep the previous lenient behaviour.
