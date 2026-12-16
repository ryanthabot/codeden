---
section: fixed
---

- **Permanent SQL errors fail fast instead of retrying.** "Failed to execute statement" alone is no longer treated as a busy database: a constraint violation or a missing table now fails the turn right away, while busy, locked or full database messages are still retried.
