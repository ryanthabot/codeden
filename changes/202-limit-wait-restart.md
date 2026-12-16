---
section: fixed
---

- **A role's message waiting for a usage limit survives a restart.** When every model is limited, the orchestrator's or a PM's message now waits with the session instead of only in memory, so a server restart tries it again at the reset rather than dropping it silently. If the wait is dropped anyway (the session was stopped or archived, or nothing could take it), the inbox says so instead of saying nothing.
