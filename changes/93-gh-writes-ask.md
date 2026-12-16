---
section: security
---

- **Writing `gh` commands need approval.** At the default Auto permission level, a `gh` command that changes something - merging or closing a pull request, a `gh api` request that isn't a plain GET (another method, or `-f`/`-F`/`--input` fields), creating a release, setting a secret, running a workflow, and the other verbs that don't only read - now asks like a write outside the worktree instead of running freely. Reading commands (`gh pr view`, `diff`, `checks`, `gh issue list`, `gh run view`, a GET `gh api`) run as before, and read-only sessions still refuse the writing ones.
