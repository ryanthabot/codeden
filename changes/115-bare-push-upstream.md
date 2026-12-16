---
section: fixed
---

- **A bare `git push` asks when the branch's upstream was retargeted.** `git branch -u origin/main` is harmless on its own, but the `git push` after it (no refspec) follows that upstream, so the session's work could land on the default branch past the pull request, the second reading and CI. A bare push is now free only when the checked-out branch's configured upstream is the session's own branch; otherwise it asks like an explicit push elsewhere.
