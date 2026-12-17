---
section: fixed
---

- **A finished audit survives a CI kick that updates the branch.** When CI never started and the factory brings the pull request up to date on GitHub, the head it updated is marked like the merge queue's updates, so the audit that already ran for it is reused on the new head instead of running again (or staying pending when the builder's worktree is gone or dirty).
