---
section: security
---

- **Full still asks for the truly dangerous set.** On Full, ordinary work inside the worktree (commands, installs, edits, checks) still runs without a prompt, but secrets and credentials reads, writes or deletes outside the worktree, force pushes and other destructive git, and code downloaded to run now ask, as they do at Auto. So do actions that leave the machine or destroy data: publishing a package, deploying or changing a live system, signing in to an account, sending data elsewhere, and database commands that drop or rewrite data.
