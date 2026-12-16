---
section: changed
---

- **A held upstream sync is a held factory issue, not just a red run.** When syncing the official project's main into ours is held by a conflict, a failing check or another failure, the sync workflow opens one issue labelled `factory:hold` with the conflicting paths (or the failing check), the next step and a link to the run, and updates that same issue on every later held run instead of opening another. The Factory view lists it as held. A run that merges the sync, or finds nothing to sync, closes it, so a resolved sync clears the hold by itself.
