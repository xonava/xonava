# Leases

A lease identifies its resource, owner, a `fence` (`FencingToken`: resource `lease:<scope>:<namespace>:<id>`, owner and opaque token), a monotonically increasing fencing counter (`fencingToken`, for downstream systems that order writers by number) and expiry. Acquisition succeeds only when no live lease exists. `renew`, `release` and `assertCurrent` take the resource and the `fence` and throw `FencedOutError` (`STALE_CLAIM`) unless it is the live grant of exactly that resource. The stored JSON keeps `claimToken`; the fence is derived from it.

Every protected write checks current claim identity and unexpired ownership in the same backend condition. A stale owner cannot write after expiry or replacement, even if its process resumes later.
