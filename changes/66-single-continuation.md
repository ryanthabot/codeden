---
section: fixed
---

- **A failed turn is continued once.** When a usage limit moves an agent session to another model, the automatic retry no longer sends a second "continue where you left off" message for the same failure - also when the limit's reset was already past and both were due at once.
