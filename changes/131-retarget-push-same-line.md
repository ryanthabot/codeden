---
section: fixed
---

- **A retarget and push on one line asks.** A line is classified before any of it runs, so `git branch -u origin/main && git push` (or a `git config branch.<name>.merge` write before the push) was judged by the old upstream, the session's own branch, and the bare push could then land the work on the default branch. A bare push after a retarget in the same line is now judged as going somewhere that isn't the session's own branch, so it asks like any other push elsewhere.
