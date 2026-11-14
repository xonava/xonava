---
"@xonava/core": patch
---

ABAC catalog `date` fields can opt in to strict calendar dates with `strictDate: true`. A write to such a field must be a real `YYYY-MM-DD` string or a `Date` at exactly UTC midnight (evaluated as its calendar date); any other `Date`, an invalid `Date`, a number or another type is rejected with `ValidationError` before the write is authorized, which closes the gap where a non-midnight server-written `Date` could slip past a date-equality deny. Default behaviour is unchanged.
