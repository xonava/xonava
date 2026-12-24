---
"@xonava/core": patch
---

A read no longer fails when its result cannot be stored in the cache (the backend is down, throttled, or the value is too large). In a correctness-critical cache, which every read with permission rules uses, that failure reached the caller although the data had been read. It is now reported to telemetry and the data is returned, over any cache adapter.
