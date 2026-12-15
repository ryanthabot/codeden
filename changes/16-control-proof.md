---
section: added
---

- **Proof on the control page.** Each finished item or pull request now shows the checks that ran and how they ended, links to its test results and screenshots when they were captured, and an explicit list of what was not checked (a skipped check, a missing pull request, an unwatched default branch): a blank is never read as passed. Merged and live are separate labels: **Live** only when CI on the default branch passed after the merge, **Merged · CI running** while it runs, **Merged · not live** when it failed or the merge was reverted, and **Merged · live not checked** when nothing watched it.
