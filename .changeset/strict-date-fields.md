---
"@xonava/core": patch
---

ABAC catalog `date` fields can opt in to strict calendar dates with `strictDate: true`. A write to such a field must be a real `YYYY-MM-DD` string; any `Date` (even at UTC midnight, since drivers serialize a `Date` in the process's local time zone), number or other type is rejected with `ValidationError` before the write is authorized, which closes the gap where a server-written `Date` could slip past a date-equality deny. Default behaviour is unchanged.
