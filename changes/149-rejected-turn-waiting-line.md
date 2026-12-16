---
section: fixed
---

- **A turn refused with "reject" leaves the shared limit's waiting line at once.** A message refused for the shared turn limit by a caller that asked to reject it (a factory wake, for one) is no longer kept in line after the error: it stops capping other projects at half the limit, and a freed slot no longer retries a turn that already failed.
