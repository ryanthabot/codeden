---
section: fixed
---

- **A restored role session delivers its queue again.** When a provider switch is abandoned (its timeout, a Stop or a new message) after it retired the orchestrator's or a PM's session, that session is put back and opened again, so its waiting messages are sent instead of sitting silently in the queue of a stopped session until the next message or wake.
