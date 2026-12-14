---
section: fixed
---

- **Busy OpenCode database no longer ends a turn for good.** When OpenCode's shared SQLite database refuses a write because another session's server is writing ("Failed to execute statement", "Storage is in use by another process"), CodeDen now reports it as a temporary failure, so the session is continued after a short wait instead of staying failed.
