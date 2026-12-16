---
section: fixed
---

- **The factory's audit no longer waits forever on a dirty builder worktree.** When a builder ended its turn with uncommitted changes (or its worktree was not checked out at the PR head), the security check stayed pending on every tick and nothing acted on the cause. The builder is now asked once per head to commit and push what belongs to the PR (or check out the PR head), and the item fails with a clear reason if its worktree still can't certify the head after that turn.
