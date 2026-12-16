---
section: fixed
---

- **An abandoned provider switch no longer leaves a role session running.** When a switch was abandoned right after its replacement session started, that session is now stopped on the runner as well as archived in the database, instead of keeping its provider process alive with no role pointing at it.
