---
section: fixed
---

- **A restored role session delivers its queue.** When a provider switch is abandoned after the orchestrator's or a PM's session was retired (a Stop, a new message or the switch's timeout), the session is restored as the role's again. If messages were waiting in its queue, it now starts again and sends them, instead of staying stopped and leaving the work silent until the next message or wake-up.
