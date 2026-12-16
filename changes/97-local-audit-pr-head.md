---
section: fixed
---

- **The factory's audit only counts for the pull request's head.** The local audit now runs only when the builder's worktree is checked out at the PR's head commit and clean, before and after the scan, as the remote audit already required. Otherwise the security check waits, saying why, instead of passing on code the pull request doesn't contain.
