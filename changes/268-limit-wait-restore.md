---
section: fixed
---

- **A limit wait no longer comes back with a restored session.** A role session waiting for every model's usage limit to reset kept that wait when it was archived, so restoring it (an abandoned provider switch puts the retired session back) and restarting CodeDen armed a retry for a reset that could be long past, sending the role's old message at once or at the wrong time. Archiving a session now drops its wait, in the same step.
