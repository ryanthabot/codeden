---
section: changed
---

- **Worktree cleanup now runs under storage pressure, not only on age.** When the workspace budget is nearly full, or a new session finds no room for its worktree, CodeDen sweeps first and releases the least valuable checkouts: merged work, then branches with a pull request, then ended sessions with unmerged work, then idle ones, oldest first, until the total is back to half the budget. A session start waits for a sweep already running instead of queueing behind a stale total. Worktrees of running or waiting sessions, pinned ones and ones with uncommitted changes are never released.
