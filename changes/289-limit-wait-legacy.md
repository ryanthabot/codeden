---
section: fixed
---

- **A limit wait left by an older version no longer re-arms after its session is restored.** A role session waiting for every model's usage limit that was archived before CodeDen dropped such waits kept it in its saved state. Restoring the session (an abandoned provider switch puts it back) and restarting could then send the role's old message at once, for a reset long past. A restart now drops the wait of an archived session.
