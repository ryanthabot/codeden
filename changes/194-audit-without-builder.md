---
section: fixed
---

- **An audit with no builder worktree no longer waits forever.** An item in verification whose builder session is gone (an automatic revert opened through the GitHub API has none) still needs the configured audit command, but there is nowhere to run it. After the CI grace it now fails as stuck, with an inbox item or a recorded decision that names the audit and says a person can run it or restore the builder, instead of sitting in verification and holding its issue.
