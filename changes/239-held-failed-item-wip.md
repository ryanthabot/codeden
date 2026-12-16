---
section: fixed
---

- **A held issue's failed item no longer counts against the work-in-progress limit.** A failed item that the loop would put back by itself (an infrastructure failure) and that owns an open pull request is no longer counted while its issue carries `factory:hold`, so holding it no longer stops new builds, the scout or approved specs; releasing the issue counts it again.
