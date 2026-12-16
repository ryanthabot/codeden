---
section: fixed
---

- **A message or wake after a failed role start reaches the role again.** When the orchestrator's or a PM's session failed to start and was being moved to another model of the same provider, a provider setting change could replace the role meanwhile: the recovery then handed back the retired, archived conversation, and the message or wake was refused. It now uses the role's current conversation.
