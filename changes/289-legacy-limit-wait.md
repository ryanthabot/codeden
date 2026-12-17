---
section: fixed
---

- **A limit wait saved by an older version no longer comes back with a restored session.** A role session archived while waiting for every model's usage limit could keep that wait in its saved state, and restoring it later armed a retry for a reset long past, sending the role's old message at once. Starting CodeDen now drops such a wait as soon as it is found on an archived session.
