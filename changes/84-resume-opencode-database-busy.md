---
section: fixed
---

- **Resuming a session no longer fails while OpenCode's database is busy.** Resuming an existing OpenCode session (reading it, setting its permissions and model) now retries with the same short backoff as creating one when the shared SQLite database is locked by another writer ("Failed to execute statement", "Storage is in use by another process"). Other errors still fail right away, a missing session still starts a new one, and a lock that stays says the database was busy instead of showing a bare 500.
