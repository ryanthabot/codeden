---
section: fixed
---

- **A message re-queued after a refused provider fallback is no longer delivered twice.** When a role's provider hit a limit and its fallback was refused while the failed turn's message was still on its way to the runner, CodeDen put that message back in the queue, so the agent got the same input twice. It now goes back to the queue only when that delivery no longer carries it.
