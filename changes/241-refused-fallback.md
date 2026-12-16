---
section: fixed
---

- **A refused provider fallback no longer drops the failed turn's message.** When a role's provider hit a limit and its session could not be moved to another one (another change of that role was under way, or a turn was running again), CodeDen reported the turn as taken over and never sent its message again. It now puts the message back in the session's queue and lets the turn's continuation be decided again.
