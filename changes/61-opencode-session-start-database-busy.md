---
section: fixed
---

- **A locked OpenCode database no longer stops a session from starting.** Creating a session now retries, with a short backoff, when OpenCode's shared SQLite database is busy with another writer ("Failed to execute statement", "Storage is in use by another process"), so the session starts once the other writer is done. Other errors still fail right away, and a lock that stays says the database was busy instead of showing a bare 500.
