---
section: fixed
---

- **The factory asks its builder to commit before the audit waits forever.** When the local audit can't certify the pull request's head because the builder's worktree has uncommitted changes or untracked files, the builder is now asked once per head to commit and push them. If its turn ends with the worktree still dirty, the item fails with the reason instead of staying in verification indefinitely.
